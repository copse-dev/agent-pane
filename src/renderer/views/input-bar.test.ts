import '../../../tests/setup-dom.ts'
import { afterEach, before, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { createStore } from '@shared/store/store.ts'
import {
  addMessage,
  getThreadById,
  setThreadDraftPrompt,
  setThreadTitle,
  switchThread,
} from '@shared/store/thread-helpers.ts'
import type { ContextBreakdown, Thread, ThreadCatalogHit, StreamChunk } from '@shared/types'
import type { ContainerRunProgress } from '@shared/types/container-run.ts'
import { containerRunToolCall } from '@shared/store/container-run-card.ts'
import type { ClientActionCommand, ClientActionOffer } from '@shared/client-actions.ts'
import type { ApiClient } from '../../preload/api.d.ts'
import { startAgentController } from '../controller/agent.ts'
import { mountInputBar } from './input-bar.ts'
import { CHIP_CHAR } from './composer-editor.ts'
import { carryRunningThreads, adoptBackgroundThreads } from '../controller/background-threads.ts'
import { commitThreadModelSelection } from '../controller/model-selection.ts'
import { mountProjectsPane } from './projects-pane.ts'
import type { ArchiveAttachmentRef } from '@shared/archive/archive-media.ts'
import type { PreparedThreadCheckout, ThreadCheckoutPreview } from '@shared/types/worktree.ts'
import type { SkillSummary } from '@shared/types/skills.ts'
import { createFakeApi } from '../fake-api.test-support.ts'
import { getPromptAttachmentHandlers } from '../attachments/prompt-attachments.ts'
import { patchPreviewDialog } from '../attachments/preview-dialog.test-support.ts'
import { registerShellCatalog } from '../terminal/shell-catalog.ts'
import { installTooltips } from '../dom/tooltip.ts'
import { acceptMobileChat } from '../controller/mobile-chat.ts'
import { acceptThreadPrompt } from '../controller/thread-prompts.ts'

class TestResizeObserver {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}

Object.defineProperties(globalThis, {
  ResizeObserver: { configurable: true, value: TestResizeObserver },
  requestAnimationFrame: {
    configurable: true,
    value: (callback: FrameRequestCallback): number =>
      window.setTimeout(() => {
        callback(Date.now())
      }, 0),
  },
  cancelAnimationFrame: {
    configurable: true,
    value: (id: number): void => {
      window.clearTimeout(id)
    },
  },
  MutationObserver: { configurable: true, value: window.MutationObserver },
})

function thread(branch?: string): Thread {
  const value: Thread = {
    id: 'thread-1',
    title: 'Test thread',
    status: 'idle',
    messages: [],
    usage: { inputTokens: 0, outputTokens: 0 },
    createdAt: 1,
    updatedAt: 1,
  }
  if (branch) value.gitBranch = branch
  return value
}

function createApi(options: {
  currentBranch: string
  getCurrentBranch?: () => string
  readCurrentBranch?: ApiClient['git']['currentBranch']
  readDefaultBranch?: ApiClient['git']['getDefaultBranch']
  branchStatusCurrentBranch?: string
  onBranchStatus?: () => void
  branches?: Awaited<ReturnType<ApiClient['git']['listBranches']>>
  onAbort?: ApiClient['agent']['abort']
  onRun?: ApiClient['agent']['run']
  onCheckoutBranch?: (branch: string) => Promise<void>
  onPrepareCheckout?: ApiClient['agent']['prepareCheckout']
  onPreviewCheckout?: () => Promise<ThreadCheckoutPreview>
  listSkills?: () => Promise<SkillSummary[]>
  availableProviders?: () => Promise<
    Awaited<ReturnType<ApiClient['settings']['availableProviders']>>
  >
  openRouterModels?: () => Promise<Awaited<ReturnType<ApiClient['openRouter']['models']>>>
  lmStudioModelInfo?: () => Promise<Awaited<ReturnType<ApiClient['lmStudio']['modelInfo']>>>
  /** Turn the experimental container-run setting on for the mounted bar. */
  containerRunsEnabled?: boolean
  onDescribeImages?: ApiClient['agent']['describeImages']
  estimateContext?: ApiClient['agent']['estimateContext']
  promptState?: { startingCommit: string | null; dirty: boolean }
  /** Live prompt state, for flows where the checkout moves mid-send. */
  getPromptState?: () => { startingCommit: string | null; dirty: boolean }
  readPromptState?: ApiClient['git']['promptState']
  onExportArchive?: (projectId: string, threadId: string) => void
  onAttachArchive?: (projectId: string, threadId: string, name: string, bytes?: Uint8Array) => void
  onRecordModelSelection?: ApiClient['threads']['recordModelSelection']
  catalogThreads?: ThreadCatalogHit[]
  getThreadClassifierUse?: ApiClient['usage']['getThreadClassifierUse']
}): ApiClient {
  return ((): ApiClient => {
    const base = createFakeApi()
    return {
      ...base,
      agent: {
        ...base['agent'],
        abort: options.onAbort ?? (async (): Promise<void> => {}),
        run: options.onRun ?? (async (): Promise<void> => {}),
        describeImages: options.onDescribeImages ?? base['agent'].describeImages,
        estimateContext: options.estimateContext ?? base['agent'].estimateContext,
        prepareCheckout:
          options.onPrepareCheckout ??
          (async (): Promise<PreparedThreadCheckout> => ({
            checkoutMode: 'shared',
            choice: 'automatic',
            branch: options.currentBranch,
          })),
        previewCheckout:
          options.onPreviewCheckout ??
          (async (): Promise<ThreadCheckoutPreview> => ({ checkoutMode: 'shared' })),
        suggestFollowUps: async () => [],
        refreshModelContext: async (): Promise<void> => {},
        onRefreshContextEstimate: () => () => {},
      },
      fs: {
        ...base['fs'],
        onChanged: () => () => {},
      },
      usage: {
        ...base['usage'],
        getThreadClassifierUse:
          options.getThreadClassifierUse ?? base['usage'].getThreadClassifierUse,
      },
      security: {
        ...base['security'],
        getGuardedYolo: async (threadId: string) => ({
          threadId,
          phase: 'off',
          containment: 'unsandboxed',
          expiresAt: null,
        }),
        enableGuardedYolo: async (threadId: string) => ({
          threadId,
          phase: 'off',
          containment: 'unsandboxed',
          expiresAt: null,
        }),
        disableGuardedYolo: async (threadId: string) => ({
          threadId,
          phase: 'off',
          containment: 'unsandboxed',
          expiresAt: null,
        }),
        onGuardedYoloChanged: () => () => {},
      },
      git: {
        ...base['git'],
        currentBranch:
          options.readCurrentBranch ??
          (async (): ReturnType<ApiClient['git']['currentBranch']> =>
            options.getCurrentBranch?.() ?? options.currentBranch),
        branchStatus: async (): ReturnType<ApiClient['git']['branchStatus']> => {
          options.onBranchStatus?.()
          return {
            currentBranch:
              options.branchStatusCurrentBranch ??
              options.getCurrentBranch?.() ??
              options.currentBranch,
            pr: null,
          }
        },
        promptState:
          options.readPromptState ??
          (async (): ReturnType<ApiClient['git']['promptState']> =>
            options.getPromptState?.() ??
            options.promptState ?? { startingCommit: null, dirty: false }),
        checkoutBranch: async (
          _projectId: string,
          _threadId: string,
          branch: string,
        ): Promise<void> => {
          await options.onCheckoutBranch?.(branch)
        },
        listBranches: async () =>
          options.branches ?? [{ name: options.currentBranch, lastCommitDate: '2024-01-01' }],
        getDefaultBranch: options.readDefaultBranch ?? (async (): Promise<string> => 'main'),
      },
      lmStudio: {
        ...base['lmStudio'],
        models: async () => [],
        modelInfo:
          options.lmStudioModelInfo ??
          (async (): Promise<Array<{ id: string; supportsImages?: boolean }>> => []),
      },
      openRouter: {
        ...base['openRouter'],
        models: options.openRouterModels ?? (async (): Promise<[]> => []),
      },
      settings: {
        ...base['settings'],
        availableProviders:
          options.availableProviders ??
          (async (): Promise<{ anthropic: true; openai: true }> => ({
            anthropic: true,
            openai: true,
          })),
        extraProviders: async () => [],
        get: async (key: string): Promise<unknown> =>
          key === 'containerRunsEnabled' && options.containerRunsEnabled === true
            ? true
            : undefined,
        set: async (): Promise<void> => {},
      },
      plugins: {
        ...base['plugins'],
        // Memories / Roadmap are gated on first-party plugins after migration off
        // their retired settings; the panel controls read `plugins:list` on mount.
        // Default OFF (empty list) keeps those panes hidden.
        list: async () => ({ plugins: [] }),
        setEnabled: async () => ({ plugins: [] }),
        setSetting: async () => ({ plugins: [] }),
      },
      skills: {
        ...base['skills'],
        list: options.listSkills ?? (async (): Promise<SkillSummary[]> => []),
      },
      index: {
        ...base['index'],
        status: async () => ({
          fileIndex: { phase: 'idle' },
          semantic: { phase: 'idle' },
        }),
        onStatusChanged: () => () => {},
      },
      threads: {
        ...base['threads'],
        catalog: async (): Promise<ThreadCatalogHit[]> => options.catalogThreads ?? [],
        recordModelSelection:
          options.onRecordModelSelection ?? base['threads'].recordModelSelection,
        listOrphans: async () => [],
        // A zip magic number is enough: nothing here unpacks it, and the bytes
        // are only ever asserted on as the payload handed to `archive:attach`.
        exportArchive: async (
          projectId: string,
          threadId: string,
        ): ReturnType<ApiClient['threads']['exportArchive']> => {
          options.onExportArchive?.(projectId, threadId)
          return {
            bytes: new Uint8Array([80, 75, 3, 4]),
            build: {
              version: '1.2.3',
              buildCommit: '0123456789abcdef0123456789abcdef01234567',
              buildDirty: false,
              packaged: true,
              platform: 'darwin',
              capturedAt: '2026-08-14T09:30:00.000Z',
            },
          }
        },
      },
      archive: {
        // Mirrors storeArchiveAttachment: the stored path is under whichever
        // thread was active at attach time.
        attach: async (
          projectId: string,
          threadId: string,
          archive: { name: string; bytes?: Uint8Array },
        ): Promise<ArchiveAttachmentRef> => {
          options.onAttachArchive?.(projectId, threadId, archive.name, archive.bytes)
          return {
            path: `/store/${threadId}/blobs/media/uuid-${archive.name}`,
            name: archive.name,
            sizeBytes: 8,
          }
        },
      },
    } satisfies ApiClient
  })()
}

async function settle(): Promise<void> {
  await Promise.resolve()
  await Promise.resolve()
}

async function flush(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0))
  await settle()
}

function deferred<T>(): {
  promise: Promise<T>
  resolve: (value: T) => void
  reject: (error: Error) => void
} {
  let resolve: (value: T) => void = () => {}
  let reject: (error: Error) => void = () => {}
  const promise = new Promise<T>((innerResolve, innerReject) => {
    resolve = innerResolve
    reject = innerReject
  })
  return { promise, resolve, reject }
}

afterEach(() => {
  document.body.replaceChildren()
})

describe('composer observes external submission completion', () => {
  for (const source of ['phone', 'thread prompt'] as const) {
    it(`re-enables after a ${source} queues without a later store update`, async () => {
      const active: Thread = { ...thread(), status: 'running', worktreeChoice: 'automatic' }
      const store = createStore({
        workspaceRoot: '/repo',
        projects: [{ id: 'project-1', name: 'Project', path: '/repo' }],
        activeProjectId: 'project-1',
        activeThreadId: active.id,
        threads: [active],
      })
      const api = createApi({ currentBranch: 'main' })
      const host = document.createElement('div')
      document.body.append(host)
      const bar = mountInputBar(host, store, api)
      try {
        await flush()
        const button = host.querySelector<HTMLButtonElement>('.submit-btn')
        assert.ok(button)
        assert.equal(button.disabled, false)
        const command = {
          id: 'external-submit',
          projectId: 'project-1',
          text: 'Check the build',
          expiresAt: Date.now() + 60_000,
        }
        const result =
          source === 'phone'
            ? await acceptMobileChat(store, api, {
                ...command,
                messageId: 'external-submit-message',
                threadId: active.id,
                createThread: false,
              })
            : await acceptThreadPrompt(store, api, {
                ...command,
                sourceThreadId: 'another-thread',
                thread: active,
              })
        assert.equal(result.ok, true)
        assert.equal(getThreadById(store, active.id)?.pendingMessages?.length, 1)
        // No flush, token, git-status event or unrelated state write repairs this.
        assert.equal(button.disabled, false)
      } finally {
        bar.unmount()
      }
    })
  }
})

describe('input bar resolved model label', () => {
  it('updates before the first token, replaces an older resolution, and ignores other threads', async () => {
    const active = { ...thread(), model: 'auto:balanced', resolvedModel: 'gpt-5.6-sol' }
    const other = { ...thread(), id: 'thread-2', model: 'auto:balanced' }
    const store = createStore({
      workspaceRoot: '/repo',
      projects: [{ id: 'project-1', name: 'Project', path: '/repo' }],
      activeProjectId: 'project-1',
      activeThreadId: active.id,
      threads: [active, other],
    })
    let send: (threadId: string, chunk: StreamChunk) => void = () => {
      throw new Error('chunk handler not installed')
    }
    const base = createApi({ currentBranch: 'main' })
    const api: ApiClient = {
      ...base,
      agent: {
        ...base.agent,
        onChunk: (handler) => {
          send = handler
          return () => {}
        },
      },
    }
    const host = document.createElement('div')
    document.body.append(host)
    const bar = mountInputBar(host, store, api)
    const stop = startAgentController(store, api)
    try {
      await new Promise((resolve) => setTimeout(resolve, 0))
      const label = host.querySelector('.model-picker-label')
      assert.ok(label)
      assert.equal(label.textContent, 'GPT-5.6 Sol')
      send(active.id, {
        type: 'turn_parameters',
        model: 'claude-sonnet-4-6',
        parameters: {},
        requestedModel: 'auto:balanced',
      })
      assert.equal(label.textContent, 'Claude Sonnet 4.6')
      assert.equal(getThreadById(store, active.id)?.resolvedModel, 'claude-sonnet-4-6')
      assert.equal(getThreadById(store, active.id)?.model, 'auto:balanced')
      assert.equal(getThreadById(store, active.id)?.messages.length, 0)
      send(other.id, { type: 'turn_parameters', model: 'gpt-5.6-sol', parameters: {} })
      assert.equal(label.textContent, 'Claude Sonnet 4.6')
      send(active.id, { type: 'turn_parameters', model: 'gpt-5.6-sol', parameters: {} })
      assert.equal(label.textContent, 'GPT-5.6 Sol')
      assert.equal(store.getState().activeThreadId, active.id)
      send(active.id, { type: 'text', text: 'Hello' })
      assert.equal(getThreadById(store, active.id)?.messages[0]?.model, 'gpt-5.6-sol')
    } finally {
      stop()
      bar.unmount()
    }
  })
})

describe('input bar running attribution', () => {
  it('uses the submit action alone to show queueing while a turn is running', async () => {
    const running = thread()
    running.status = 'running'
    const store = createStore({
      workspaceRoot: '/repo',
      projects: [{ id: 'project-1', name: 'Project', path: '/repo' }],
      activeProjectId: 'project-1',
      activeThreadId: running.id,
      threads: [running],
    })
    const host = document.createElement('div')
    document.body.append(host)

    mountInputBar(host, store, createApi({ currentBranch: 'main' }))
    await settle()

    const submit = host.querySelector<HTMLButtonElement>('.submit-btn')
    assert.equal(host.querySelector('.footer-running'), null)
    assert.ok(submit)
    assert.equal(submit.textContent, 'Queue')
    assert.equal(submit.getAttribute('aria-label'), 'Queue message')
  })
})

describe('input bar selection replies', () => {
  it('quotes the reply into the current draft and sends through the normal submission path', async () => {
    const payloads: string[] = []
    const store = createStore({
      workspaceRoot: '/repo',
      projects: [{ id: 'project-1', name: 'Project', path: '/repo' }],
      activeProjectId: 'project-1',
      activeThreadId: 'thread-1',
      threads: [thread('main')],
    })
    addMessage(store, 'thread-1', 'assistant', 'Selected context')
    const host = document.createElement('div')
    document.body.append(host)
    mountInputBar(
      host,
      store,
      createApi({
        currentBranch: 'main',
        onRun: async (_projectId, _threadId, payload) => {
          payloads.push(payload)
        },
      }),
    )
    await flush()
    const composer = host.querySelector<HTMLElement>('.prompt-input')
    const handlers = getPromptAttachmentHandlers()
    assert.ok(composer && handlers?.sendQuotedReply)
    composer.textContent = 'Existing draft.'
    composer.dispatchEvent(new Event('input', { bubbles: true }))
    handlers.attachFile({ path: 'context.ts', content: 'Existing attachment' })
    assert.equal(await handlers.sendQuotedReply('Selected context', 'My reply.'), true)
    await flush()
    assert.equal(payloads.length, 1)
    assert.match(payloads[0] ?? '', /Existing draft/)
    assert.match(payloads[0] ?? '', /> Selected context/)
    assert.match(payloads[0] ?? '', /My reply/)
    assert.match(payloads[0] ?? '', /Existing attachment/)
    const lastUser = getThreadById(store, 'thread-1')
      ?.messages.slice()
      .reverse()
      .find((message) => message.role === 'user')
    assert.equal(lastUser?.content, 'Existing draft.\n\n> Selected context\n\nMy reply.')
    assert.equal(composer.textContent, '')
  })

  it('replaces the composer with the given text and sends it through the normal submission path', async () => {
    const payloads: string[] = []
    const store = createStore({
      workspaceRoot: '/repo',
      projects: [{ id: 'project-1', name: 'Project', path: '/repo' }],
      activeProjectId: 'project-1',
      activeThreadId: 'thread-1',
      threads: [thread('main')],
    })
    const host = document.createElement('div')
    document.body.append(host)
    mountInputBar(
      host,
      store,
      createApi({
        currentBranch: 'main',
        onRun: async (_projectId, _threadId, payload) => {
          payloads.push(payload)
        },
      }),
    )
    await flush()
    const composer = host.querySelector<HTMLElement>('.prompt-input')
    const handlers = getPromptAttachmentHandlers()
    assert.ok(composer && handlers?.sendMessage)
    composer.textContent = 'A draft that should be replaced.'
    composer.dispatchEvent(new Event('input', { bubbles: true }))
    assert.equal(await handlers.sendMessage('Fix the failing check.'), true)
    await flush()
    assert.equal(payloads.length, 1)
    assert.match(payloads[0] ?? '', /Fix the failing check\./)
    assert.doesNotMatch(payloads[0] ?? '', /A draft that should be replaced/)
    const lastUser = getThreadById(store, 'thread-1')
      ?.messages.slice()
      .reverse()
      .find((message) => message.role === 'user')
    assert.equal(lastUser?.content, 'Fix the failing check.')
    assert.equal(composer.textContent, '')
  })

  it('does not send when there is no active thread', async () => {
    const store = createStore({
      workspaceRoot: '/repo',
      projects: [{ id: 'project-1', name: 'Project', path: '/repo' }],
      activeProjectId: 'project-1',
      activeThreadId: null,
      threads: [],
    })
    const host = document.createElement('div')
    document.body.append(host)
    mountInputBar(host, store, createApi({ currentBranch: 'main' }))
    await flush()
    const handlers = getPromptAttachmentHandlers()
    assert.ok(handlers?.sendMessage)
    assert.equal(await handlers.sendMessage('Fix the failing check.'), false)
  })

  it('leaves the quote and reply in the composer when normal sending fails', async () => {
    const store = createStore({
      workspaceRoot: '/repo',
      projects: [{ id: 'project-1', name: 'Project', path: '/repo' }],
      activeProjectId: 'project-1',
      activeThreadId: 'thread-1',
      threads: [thread('main')],
    })
    addMessage(store, 'thread-1', 'assistant', 'Selected context')
    const host = document.createElement('div')
    document.body.append(host)
    mountInputBar(
      host,
      store,
      createApi({
        currentBranch: 'main',
        readCurrentBranch: async () => {
          throw new Error('Git unavailable')
        },
      }),
    )
    await flush()
    const handlers = getPromptAttachmentHandlers()
    assert.ok(handlers?.sendQuotedReply)
    assert.equal(await handlers.sendQuotedReply('Selected context', 'Keep this reply.'), true)
    assert.equal(
      host.querySelector('.prompt-input')?.textContent,
      '> Selected context\n\nKeep this reply.',
    )
    assert.equal(
      getThreadById(store, 'thread-1')?.messages.filter((message) => message.role === 'user')
        .length,
      0,
    )
  })
})

describe('input bar first-message checkout', () => {
  for (const switchWhileWaiting of [false, true]) {
    it(`waits for the original default branch on immediate first submit (switch=${String(switchWhileWaiting)})`, async () => {
      const defaultBranch = deferred<string | null>()
      const bases: (string | undefined)[] = []
      const owners: string[] = []
      const store = createStore({
        workspaceRoot: '/repo',
        projects: [{ id: 'project-1', name: 'Project', path: '/repo' }],
        activeProjectId: 'project-1',
        activeThreadId: 'thread-1',
        threads: [thread(), { ...thread(), id: 'thread-2', draftPrompt: 'Other draft' }],
      })
      const host = document.createElement('div')
      document.body.append(host)
      mountInputBar(
        host,
        store,
        createApi({
          currentBranch: 'feature/left-behind',
          branches: [
            { name: 'main', lastCommitDate: '2024-01-01' },
            { name: 'release', lastCommitDate: '2024-01-02' },
            { name: 'feature/left-behind', lastCommitDate: '2024-01-03' },
          ],
          readDefaultBranch: async (projectId, threadId) => {
            owners.push(`${projectId}/${threadId}`)
            return threadId === 'thread-1' ? defaultBranch.promise : 'release'
          },
          onPrepareCheckout: async (_project, target, _prompt, _choice, _model, base) => {
            assert.equal(target, 'thread-1')
            bases.push(base)
            return {
              checkoutMode: 'shared',
              choice: 'automatic',
              branch: base ?? 'feature/left-behind',
            }
          },
        }),
      )
      const composer = host.querySelector<HTMLElement>('.prompt-input')
      const submit = host.querySelector<HTMLButtonElement>('.submit-btn')
      assert.ok(composer)
      assert.ok(submit)
      composer.textContent = 'Start before the footer has loaded'
      submit.click()
      await flush()
      assert.deepEqual(bases, [], 'checkout must wait rather than snapshot an undefined base')
      if (switchWhileWaiting) {
        switchThread(store, 'thread-2')
        await flush()
      }
      defaultBranch.resolve('main')
      await flush()
      await flush()
      assert.deepEqual(bases, ['main'])
      assert.ok(owners.includes('project-1/thread-1'))
      assert.equal(getThreadById(store, 'thread-1')?.gitBranch, 'main')
      if (switchWhileWaiting) assert.equal(store.getState().activeThreadId, 'thread-2')
    })
  }

  it('keeps a failed default lookup retryable without sending or moving checkout', async () => {
    let fail = true
    let preparations = 0
    let runs = 0
    const store = createStore({
      workspaceRoot: '/repo',
      projects: [{ id: 'project-1', name: 'Project', path: '/repo' }],
      activeProjectId: 'project-1',
      activeThreadId: 'thread-1',
      threads: [thread()],
    })
    const host = document.createElement('div')
    document.body.append(host)
    mountInputBar(
      host,
      store,
      createApi({
        currentBranch: 'feature/left-behind',
        branches: [{ name: 'main', lastCommitDate: '2024-01-01' }],
        readDefaultBranch: async () => {
          if (fail) throw new Error('default lookup unavailable')
          return 'main'
        },
        onPrepareCheckout: async (_project, _thread, _prompt, _choice, _model, base) => {
          preparations += 1
          assert.equal(base, 'main')
          return { checkoutMode: 'shared', choice: 'automatic', branch: 'main' }
        },
        onRun: async () => {
          runs += 1
        },
      }),
    )
    const composer = host.querySelector<HTMLElement>('.prompt-input')
    const submit = host.querySelector<HTMLButtonElement>('.submit-btn')
    const error = host.querySelector<HTMLElement>('.composer-checkout-error')
    assert.ok(composer)
    assert.ok(submit)
    assert.ok(error)
    composer.textContent = 'Keep this first prompt'
    submit.click()
    await flush()
    assert.equal(preparations, 0)
    assert.equal(runs, 0)
    assert.equal(getThreadById(store, 'thread-1')?.messages.length, 0)
    assert.equal(composer.textContent, 'Keep this first prompt')
    assert.equal(error.hidden, false)
    assert.match(error.textContent, /default lookup unavailable/)
    fail = false
    host.querySelector<HTMLButtonElement>('.composer-checkout-retry-btn')?.click()
    await flush()
    await flush()
    assert.equal(preparations, 1)
    assert.equal(runs, 1)
    assert.equal(error.hidden, true)
  })

  for (const prompt of ['', 'Use the attached context']) {
    it(`snapshots attachments before async lookups and preserves the next composer (${prompt || 'attachments only'})`, async () => {
      const skills = deferred<SkillSummary[]>()
      let waitForSkills = false
      const payloads: string[] = []
      const store = createStore({
        workspaceRoot: '/repo',
        projects: [{ id: 'project-1', name: 'Project', path: '/repo' }],
        activeProjectId: 'project-1',
        activeThreadId: 'thread-1',
        threads: [thread(), { ...thread(), id: 'thread-2', draftPrompt: 'Other draft' }],
      })
      const host = document.createElement('div')
      document.body.append(host)
      mountInputBar(
        host,
        store,
        createApi({
          currentBranch: 'main',
          listSkills: () => (waitForSkills ? skills.promise : Promise.resolve([])),
          onRun: async (_projectId, _threadId, payload) => {
            payloads.push(payload)
          },
        }),
      )
      await flush()
      const composer = host.querySelector<HTMLElement>('.prompt-input')
      const submit = host.querySelector<HTMLButtonElement>('.submit-btn')
      const handlers = getPromptAttachmentHandlers()
      assert.ok(composer)
      assert.ok(submit)
      assert.ok(handlers)
      composer.textContent = prompt
      handlers.attachFile({ path: 'original.ts', content: 'original attachment' })
      if (prompt) handlers.attachTextBlock('Inline original context', 'Original paste')
      waitForSkills = true
      submit.click()
      switchThread(store, 'thread-2')
      handlers.attachFile({ path: 'other.ts', content: 'other attachment' })
      skills.resolve([])
      await flush()
      assert.equal(payloads.length, 1)
      assert.match(payloads[0] ?? '', /original attachment/)
      assert.doesNotMatch(payloads[0] ?? '', /other attachment|Other draft/)
      const sentAttachments = getThreadById(store, 'thread-1')?.messages[0]?.attachments
      assert.ok(sentAttachments)
      assert.equal(
        sentAttachments.find((attachment) => attachment.kind === 'file')?.label,
        'original.ts',
      )
      if (prompt) {
        assert.match(payloads[0] ?? '', /Inline original context/)
        const paste = sentAttachments[0]
        assert.ok(paste)
        assert.equal(paste.kind, 'paste')
        assert.equal(paste.content, 'Inline original context')
      }
      assert.equal(composer.textContent, 'Other draft')
      assert.match(host.querySelector('.attachment-chip')?.textContent ?? '', /other.ts/)
      switchThread(store, 'thread-1')
      assert.equal(composer.textContent, '')
      assert.equal(host.querySelectorAll('.attachment-chip').length, 0)
    })
  }

  it('keeps a newer edit to the original draft when its earlier send completes', async () => {
    const checkout = deferred<PreparedThreadCheckout>()
    const store = createStore({
      workspaceRoot: '/repo',
      projects: [{ id: 'project-1', name: 'Project', path: '/repo' }],
      activeProjectId: 'project-1',
      activeThreadId: 'thread-1',
      threads: [thread()],
    })
    const host = document.createElement('div')
    document.body.append(host)
    mountInputBar(
      host,
      store,
      createApi({
        currentBranch: 'main',
        onPrepareCheckout: () => checkout.promise,
      }),
    )
    const composer = host.querySelector<HTMLElement>('.prompt-input')
    const submit = host.querySelector<HTMLButtonElement>('.submit-btn')
    assert.ok(composer)
    assert.ok(submit)
    composer.textContent = 'Original request'
    submit.click()
    await flush()
    composer.textContent = 'A newer draft'
    composer.dispatchEvent(new Event('input', { bubbles: true }))
    checkout.resolve({ checkoutMode: 'shared', choice: 'shared', branch: 'main' })
    await flush()
    assert.equal(getThreadById(store, 'thread-1')?.messages[0]?.content, 'Original request')
    assert.equal(composer.textContent, 'A newer draft')
  })

  it('keeps checkout errors and retry with the owning thread', async () => {
    const gate = deferred<boolean>()
    let fail = true
    let runs = 0
    const store = createStore({
      workspaceRoot: '/repo',
      projects: [{ id: 'project-1', name: 'Project', path: '/repo' }],
      activeProjectId: 'project-1',
      activeThreadId: 'thread-1',
      threads: [thread(), { ...thread(), id: 'thread-2', draftPrompt: 'Other draft' }],
    })
    const host = document.createElement('div')
    document.body.append(host)
    mountInputBar(
      host,
      store,
      createApi({
        currentBranch: 'main',
        onPrepareCheckout: async () => {
          await gate.promise
          if (fail) throw new Error('checkout unavailable')
          return { checkoutMode: 'shared', choice: 'shared', branch: 'main' }
        },
        onRun: async () => {
          runs += 1
        },
      }),
    )
    const composer = host.querySelector<HTMLElement>('.prompt-input')
    const submit = host.querySelector<HTMLButtonElement>('.submit-btn')
    const error = host.querySelector<HTMLElement>('.composer-checkout-error')
    assert.ok(composer)
    assert.ok(submit)
    assert.ok(error)
    composer.textContent = 'Retry the original prompt'
    submit.click()
    await flush()
    switchThread(store, 'thread-2')
    gate.resolve(true)
    await flush()
    assert.equal(error.hidden, true)
    assert.equal(composer.textContent, 'Other draft')
    switchThread(store, 'thread-1')
    assert.equal(error.hidden, false)
    assert.match(error.textContent, /checkout unavailable/)
    assert.equal(composer.textContent, 'Retry the original prompt')
    assert.equal(runs, 0)
    fail = false
    host.querySelector<HTMLButtonElement>('.composer-checkout-retry-btn')?.click()
    await flush()
    assert.equal(runs, 1)
    assert.equal(error.hidden, true)
    assert.equal(composer.textContent, '')
  })

  it('dispatches a checkout that finishes after a project switch to its owning project', async () => {
    const checkout = deferred<PreparedThreadCheckout>()
    const runs: string[][] = []
    const store = createStore({
      workspaceRoot: '/repo',
      projects: [
        { id: 'project-1', name: 'Project', path: '/repo' },
        { id: 'project-2', name: 'Other project', path: '/other' },
      ],
      activeProjectId: 'project-1',
      activeThreadId: 'thread-1',
      threads: [{ ...thread(), model: 'test-model', reasoning: 'high' }],
    })
    const host = document.createElement('div')
    document.body.append(host)
    mountInputBar(
      host,
      store,
      createApi({
        currentBranch: 'main',
        onPrepareCheckout: () => checkout.promise,
        onRun: async (projectId, threadId, payload) => {
          runs.push([projectId, threadId, payload])
        },
      }),
    )
    const composer = host.querySelector<HTMLElement>('.prompt-input')
    const submit = host.querySelector<HTMLButtonElement>('.submit-btn')
    assert.ok(composer)
    assert.ok(submit)
    composer.textContent = 'Original project request'
    submit.click()
    await flush()
    store.emit('composer_draft_flush')
    carryRunningThreads(store, 'project-1', store.getState().threads)
    store.setState({
      activeProjectId: 'project-2',
      workspaceRoot: '/other',
      activeThreadId: 'thread-2',
      threads: [{ ...thread(), id: 'thread-2', draftPrompt: 'Other project draft' }],
    })
    store.emit('threads_changed')
    checkout.resolve({
      checkoutMode: 'worktree',
      choice: 'worktree',
      branch: 'copse/original',
      worktree: {
        path: '/worktrees/thread-1',
        branch: 'copse/original',
        baseBranch: 'main',
        baseCommit: 'a'.repeat(40),
        createdAt: 2,
        seededFromDirtyProject: false,
      },
      promptState: { startingCommit: 'a'.repeat(40), dirty: false },
    })
    await flush()
    assert.equal(runs.length, 1)
    const run = runs[0]
    assert.ok(run)
    assert.deepEqual(run.slice(0, 2), ['project-1', 'thread-1'])
    assert.match(run[2] ?? '', /test-model/)
    assert.match(run[2] ?? '', /"reasoning":"high"/)
    assert.match(run[2] ?? '', /"turnTreeId":/)
    const original = getThreadById(store, 'thread-1')
    assert.ok(original)
    assert.equal(original.status, 'running')
    assert.equal(original.worktree?.path, '/worktrees/thread-1')
    assert.equal(original.messages.length, 1)
    assert.equal(original.draftPrompt, undefined)
    assert.equal(composer.textContent, 'Other project draft')
    const restored = adoptBackgroundThreads(store, 'project-1', [])
    store.setState({ activeProjectId: 'project-1', threads: restored, activeThreadId: 'thread-1' })
    assert.equal(composer.textContent, '')
  })

  it('sends to the original thread after switching away during checkout without blocking other threads', async () => {
    const checkout = deferred<PreparedThreadCheckout>()
    const runs: string[] = []
    let prepares = 0
    const other: Thread = {
      ...thread('main'),
      id: 'thread-2',
      worktreeChoice: 'shared',
      draftPrompt: 'Send from the other thread',
    }
    const store = createStore({
      workspaceRoot: '/repo',
      projects: [{ id: 'project-1', name: 'Project', path: '/repo' }],
      activeProjectId: 'project-1',
      activeThreadId: 'thread-1',
      threads: [thread(), other],
    })
    const host = document.createElement('div')
    document.body.append(host)
    mountInputBar(
      host,
      store,
      createApi({
        currentBranch: 'main',
        onPrepareCheckout: () => {
          prepares += 1
          return checkout.promise
        },
        onRun: async (_projectId, threadId) => {
          runs.push(threadId)
        },
      }),
    )
    await flush()
    const composer = host.querySelector<HTMLElement>('.prompt-input')
    const submit = host.querySelector<HTMLButtonElement>('.submit-btn')
    assert.ok(composer)
    assert.ok(submit)
    composer.textContent = 'Start in the original worktree'
    composer.dispatchEvent(new Event('input', { bubbles: true }))
    submit.click()
    await flush()
    assert.equal(prepares, 1)

    switchThread(store, 'thread-2')
    submit.click()
    await flush()
    assert.deepEqual(runs, ['thread-2'], 'another thread can send while checkout is pending')
    composer.textContent = 'Keep the new draft'
    composer.dispatchEvent(new Event('input', { bubbles: true }))

    switchThread(store, 'thread-1')
    submit.click()
    await flush()
    assert.equal(prepares, 1, 'returning and pressing Send must not duplicate the pending send')
    switchThread(store, 'thread-2')
    checkout.resolve({
      checkoutMode: 'worktree',
      choice: 'worktree',
      branch: 'copse/original',
      worktree: {
        path: '/worktrees/thread-1',
        branch: 'copse/original',
        baseBranch: 'main',
        baseCommit: 'a'.repeat(40),
        createdAt: 2,
        seededFromDirtyProject: false,
      },
      promptState: { startingCommit: 'a'.repeat(40), dirty: false },
    })
    await flush()
    const original = getThreadById(store, 'thread-1')
    assert.ok(original)
    assert.equal(original.worktree?.path, '/worktrees/thread-1')
    assert.equal(original.messages.length, 1)
    assert.equal(original.messages[0]?.content, 'Start in the original worktree')
    assert.equal(original.status, 'running')
    assert.deepEqual(runs, ['thread-2', 'thread-1'])
    assert.equal(composer.textContent, 'Keep the new draft')

    switchThread(store, 'thread-1')
    assert.equal(composer.textContent, '')
    assert.equal(getThreadById(store, 'thread-2')?.draftPrompt, 'Keep the new draft')
    assert.equal(prepares, 1)
  })

  it('disables Send and clears its visible preparing tooltip after checkout', async (t) => {
    const uninstallTooltips = installTooltips()
    t.after(uninstallTooltips)
    const checkout = deferred<PreparedThreadCheckout>()
    const other: Thread = { ...thread('main'), id: 'thread-2', worktreeChoice: 'shared' }
    const store = createStore({
      workspaceRoot: '/repo',
      projects: [{ id: 'project-1', name: 'Project', path: '/repo' }],
      activeProjectId: 'project-1',
      activeThreadId: 'thread-1',
      threads: [thread(), other],
    })
    const host = document.createElement('div')
    document.body.append(host)
    mountInputBar(
      host,
      store,
      createApi({
        currentBranch: 'main',
        onPrepareCheckout: () => checkout.promise,
      }),
    )
    await flush()
    const composer = host.querySelector<HTMLElement>('.prompt-input')
    const submit = host.querySelector<HTMLButtonElement>('.submit-btn')
    assert.ok(composer)
    assert.ok(submit)
    assert.equal(submit.disabled, false)
    assert.equal(submit.getAttribute('aria-label'), 'Send message')

    composer.textContent = 'Start the first send'
    composer.dispatchEvent(new Event('input', { bubbles: true }))
    submit.click()
    await flush()
    assert.equal(
      submit.disabled,
      true,
      'Send is explicitly disabled while preparing, not just coincidentally',
    )
    assert.equal(submit.textContent, 'Send', 'the label stays Send, only the state changes')
    assert.equal(submit.getAttribute('aria-label'), 'Preparing checkout')
    assert.equal(submit.getAttribute('data-tooltip'), 'Preparing the checkout for this thread…')

    switchThread(store, 'thread-2')
    assert.equal(
      submit.disabled,
      false,
      "switching threads must show the other thread's normal Send state",
    )
    assert.equal(submit.getAttribute('aria-label'), 'Send message')

    switchThread(store, 'thread-1')
    assert.equal(submit.disabled, true)
    assert.equal(submit.getAttribute('aria-label'), 'Preparing checkout')
    submit.dispatchEvent(new window.FocusEvent('focusin', { bubbles: true }))
    const tooltip = document.querySelector<HTMLElement>('.app-tooltip')
    assert.ok(tooltip)
    assert.equal(tooltip.textContent, 'Preparing the checkout for this thread…')
    assert.equal(tooltip.hidden, false)

    checkout.resolve({ checkoutMode: 'shared', choice: 'shared', branch: 'main' })
    await flush()
    assert.equal(submit.disabled, false)
    assert.equal(submit.getAttribute('data-tooltip'), null)
    assert.equal(tooltip.hidden, true)
  })

  it('returns Send to its normal state after a failed checkout preparation', async () => {
    const gate = deferred<boolean>()
    const store = createStore({
      workspaceRoot: '/repo',
      projects: [{ id: 'project-1', name: 'Project', path: '/repo' }],
      activeProjectId: 'project-1',
      activeThreadId: 'thread-1',
      threads: [thread()],
    })
    const host = document.createElement('div')
    document.body.append(host)
    mountInputBar(
      host,
      store,
      createApi({
        currentBranch: 'main',
        onPrepareCheckout: async () => {
          await gate.promise
          throw new Error('checkout unavailable')
        },
      }),
    )
    await flush()
    const composer = host.querySelector<HTMLElement>('.prompt-input')
    const submit = host.querySelector<HTMLButtonElement>('.submit-btn')
    assert.ok(composer)
    assert.ok(submit)
    composer.textContent = 'Retry after failure'
    composer.dispatchEvent(new Event('input', { bubbles: true }))
    submit.click()
    await flush()
    assert.equal(submit.disabled, true)
    assert.equal(submit.getAttribute('aria-label'), 'Preparing checkout')

    gate.resolve(true)
    await flush()
    assert.equal(submit.disabled, false)
    assert.equal(submit.textContent, 'Send')
  })

  it('shows the shared default and lets the user opt into an isolated worktree', async () => {
    const store = createStore({
      workspaceRoot: '/repo',
      projects: [{ id: 'project-1', name: 'Project', path: '/repo' }],
      activeProjectId: 'project-1',
      activeThreadId: 'thread-1',
      threads: [thread()],
    })
    const host = document.createElement('div')
    document.body.append(host)
    mountInputBar(host, store, createApi({ currentBranch: 'main' }))
    await settle()

    const choice = host.querySelector<HTMLButtonElement>('.footer-checkout-btn')
    assert.ok(choice)
    assert.equal(choice.textContent, 'Shared checkout')
    choice.click()
    const isolated = host.querySelector<HTMLButtonElement>('[data-checkout-choice="worktree"]')
    assert.ok(isolated)
    assert.equal(isolated.hidden, false)
    isolated.click()
    assert.equal(choice.textContent, 'Isolated worktree')
  })

  it('previews an automatic project opt-in only when Git supports it', async () => {
    const store = createStore({
      workspaceRoot: '/repo',
      projects: [{ id: 'project-1', name: 'Project', path: '/repo', worktreeMode: 'always' }],
      activeProjectId: 'project-1',
      activeThreadId: 'thread-1',
      threads: [thread()],
    })
    const host = document.createElement('div')
    document.body.append(host)
    mountInputBar(
      host,
      store,
      createApi({
        currentBranch: 'main',
        onPreviewCheckout: async () => ({ checkoutMode: 'worktree' }),
      }),
    )
    await settle()

    const choice = host.querySelector<HTMLButtonElement>('.footer-checkout-btn')
    assert.ok(choice)
    assert.equal(choice.textContent, 'Isolated worktree')
  })

  it('explains a deferred worktree until the user explicitly chooses isolation', async () => {
    const store = createStore({
      workspaceRoot: '/repo',
      projects: [{ id: 'project-1', name: 'Project', path: '/repo' }],
      activeProjectId: 'project-1',
      activeThreadId: 'thread-1',
      threads: [thread()],
    })
    const host = document.createElement('div')
    document.body.append(host)
    mountInputBar(
      host,
      store,
      createApi({
        currentBranch: 'main',
        onPreviewCheckout: async () => ({ checkoutMode: 'worktree', mayDefer: true }),
      }),
    )
    await flush()
    const button = host.querySelector<HTMLButtonElement>('.footer-checkout-btn')
    assert.ok(button)
    assert.equal(button.textContent, 'Worktree as needed')
    assert.match(button.dataset['tooltip'] ?? '', /reading your checkout/)
    assert.equal(button.getAttribute('aria-description'), button.dataset['tooltip'])
    button.click()
    const isolated = host.querySelector<HTMLButtonElement>('[data-checkout-choice="worktree"]')
    assert.ok(isolated)
    isolated.click()
    assert.equal(button.textContent, 'Isolated worktree')
    assert.equal(button.hasAttribute('aria-description'), false)
    assert.equal(button.hasAttribute('data-tooltip'), false)
  })

  it('drops a deferred preview when settings change, ignoring an older response', async () => {
    const store = createStore({
      workspaceRoot: '/repo',
      projects: [{ id: 'project-1', name: 'Project', path: '/repo' }],
      activeProjectId: 'project-1',
      activeThreadId: 'thread-1',
      threads: [thread()],
    })
    const host = document.createElement('div')
    document.body.append(host)
    const older = deferred<ThreadCheckoutPreview>()
    let preview: () => Promise<ThreadCheckoutPreview> = async () => ({
      checkoutMode: 'worktree',
      mayDefer: true,
    })
    mountInputBar(
      host,
      store,
      createApi({ currentBranch: 'main', onPreviewCheckout: () => preview() }),
    )
    await flush()
    const button = host.querySelector<HTMLButtonElement>('.footer-checkout-btn')
    assert.ok(button)
    assert.equal(button.textContent, 'Worktree as needed')
    preview = (): Promise<ThreadCheckoutPreview> => older.promise
    store.emit('git_branch_changed')
    preview = async (): Promise<ThreadCheckoutPreview> => ({ checkoutMode: 'worktree' })
    store.emit('settings_changed')
    await flush()
    assert.equal(button.textContent, 'Isolated worktree')
    older.resolve({ checkoutMode: 'worktree', mayDefer: true })
    await flush()
    assert.equal(button.textContent, 'Isolated worktree')
    assert.equal(button.hasAttribute('aria-description'), false)
    assert.equal(button.hasAttribute('data-tooltip'), false)
  })

  it('does not refresh the checkout preview after the picker is hidden', async () => {
    let previews = 0
    let branchReads = 0
    const store = createStore({
      workspaceRoot: '/repo',
      projects: [{ id: 'project-1', name: 'Project', path: '/repo', worktreeMode: 'always' }],
      activeProjectId: 'project-1',
      activeThreadId: 'thread-1',
      threads: [thread()],
    })
    const host = document.createElement('div')
    document.body.append(host)
    mountInputBar(
      host,
      store,
      createApi({
        currentBranch: 'main',
        onPreviewCheckout: async () => {
          previews += 1
          return { checkoutMode: 'worktree' }
        },
        onBranchStatus: () => {
          branchReads += 1
        },
      }),
    )
    await settle()
    assert.equal(previews, 1)
    const initialBranchReads = branchReads

    store.setState({
      threads: store.getState().threads.map((value) => ({
        ...value,
        worktreeChoice: 'worktree',
      })),
    })
    store.emit('git_branch_changed')
    await settle()

    assert.equal(previews, 1)
    assert.equal(
      branchReads,
      initialBranchReads,
      'the input bar does not force a duplicate refresh',
    )
    await new Promise<void>((resolve) => setTimeout(resolve, 550))
    await settle()
    assert.equal(branchReads, initialBranchReads + 1)
  })

  it('keeps the prompt and sends nothing when checkout preparation fails', async () => {
    let runs = 0
    const store = createStore({
      workspaceRoot: '/repo',
      projects: [{ id: 'project-1', name: 'Project', path: '/repo' }],
      activeProjectId: 'project-1',
      activeThreadId: 'thread-1',
      threads: [thread()],
    })
    const host = document.createElement('div')
    document.body.append(host)
    mountInputBar(
      host,
      store,
      createApi({
        currentBranch: 'main',
        onPrepareCheckout: async () => {
          throw new Error(
            "Error invoking remote method 'agent:prepare-checkout': Error: worktree allocation failed",
          )
        },
        onRun: async () => {
          runs += 1
        },
      }),
    )
    const composer = host.querySelector<HTMLElement>('.prompt-input')
    const submit = host.querySelector<HTMLButtonElement>('.submit-btn')
    assert.ok(composer)
    assert.ok(submit)
    composer.textContent = 'Keep this prompt'
    submit.click()
    await flush()

    assert.equal(composer.textContent, 'Keep this prompt')
    assert.equal(runs, 0)
    assert.equal(store.getState().threads[0]?.messages.length, 0)
    const error = host.querySelector<HTMLElement>('.composer-checkout-error')
    assert.ok(error)
    assert.equal(error.hidden, false)
    assert.match(error.textContent, /worktree allocation failed/)
    assert.doesNotMatch(error.textContent, /invoking remote method/)
    assert.match(error.textContent, /Retry/)
    store.emit('thread_checkout_changed', 'other-thread')
    assert.equal(error.hidden, false)
    store.emit('thread_checkout_changed', 'thread-1')
    assert.equal(error.hidden, true)
    assert.equal(error.textContent.trim(), 'Retry')
    assert.equal(composer.textContent, 'Keep this prompt')
    assert.equal(runs, 0)
  })

  it('persists checkout state before recording and dispatching the first prompt', async () => {
    const order: string[] = []
    const store = createStore({
      workspaceRoot: '/repo',
      projects: [{ id: 'project-1', name: 'Project', path: '/repo' }],
      activeProjectId: 'project-1',
      activeThreadId: 'thread-1',
      threads: [thread()],
    })
    const host = document.createElement('div')
    document.body.append(host)
    mountInputBar(
      host,
      store,
      createApi({
        currentBranch: 'main',
        onPrepareCheckout: async () => {
          order.push('prepare')
          return {
            checkoutMode: 'worktree',
            choice: 'worktree',
            branch: 'copse/first-message',
            worktree: {
              path: '/worktrees/thread-1',
              branch: 'copse/first-message',
              baseBranch: 'main',
              baseCommit: 'a'.repeat(40),
              createdAt: 2,
              seededFromDirtyProject: false,
            },
          }
        },
        onRun: async () => {
          order.push('run')
        },
      }),
    )
    const choice = host.querySelector<HTMLButtonElement>('.footer-checkout-btn')
    const isolated = host.querySelector<HTMLButtonElement>('[data-checkout-choice="worktree"]')
    const composer = host.querySelector<HTMLElement>('.prompt-input')
    const submit = host.querySelector<HTMLButtonElement>('.submit-btn')
    assert.ok(choice)
    assert.ok(isolated)
    assert.ok(composer)
    assert.ok(submit)
    choice.click()
    isolated.click()
    composer.textContent = 'Start in isolation'
    submit.click()
    await flush()

    assert.deepEqual(order, ['prepare', 'run'])
    const prepared = store.getState().threads[0]
    assert.ok(prepared)
    assert.equal(prepared.worktreeChoice, 'worktree')
    assert.equal(prepared.gitBranch, 'copse/first-message')
    assert.equal(prepared.messages[0]?.content, 'Start in isolation')
    assert.equal(composer.textContent, '')
  })

  it('lets checkout bind an unbound blank thread without reading the old branch', async () => {
    let branchReads = 0
    const store = createStore({
      workspaceRoot: '/repo',
      projects: [{ id: 'project-1', name: 'Project', path: '/repo' }],
      activeProjectId: 'project-1',
      activeThreadId: 'thread-1',
      threads: [thread()],
    })
    const host = document.createElement('div')
    document.body.append(host)
    mountInputBar(
      host,
      store,
      createApi({
        currentBranch: 'main',
        readCurrentBranch: async () => {
          branchReads += 1
          return 'main'
        },
        onPrepareCheckout: async () => ({
          checkoutMode: 'shared',
          choice: 'automatic',
          branch: 'release/2026-09',
        }),
      }),
    )
    await settle()

    const composer = host.querySelector<HTMLElement>('.prompt-input')
    const submit = host.querySelector<HTMLButtonElement>('.submit-btn')
    assert.ok(composer)
    assert.ok(submit)
    composer.textContent = 'Start on the selected branch'
    submit.click()
    await flush()

    assert.equal(branchReads, 0)
    assert.equal(getThreadById(store, 'thread-1')?.gitBranch, 'release/2026-09')
  })

  it('sends the blank-thread branch selection to prepareCheckout instead of switching', async () => {
    const order: string[] = []
    const currentBranch = 'main'
    const checkouts: string[] = []
    const bases: (string | undefined)[] = []
    const store = createStore({
      workspaceRoot: '/repo',
      projects: [{ id: 'project-1', name: 'Project', path: '/repo' }],
      activeProjectId: 'project-1',
      activeThreadId: 'thread-1',
      threads: [thread()],
    })
    const host = document.createElement('div')
    document.body.append(host)
    mountInputBar(
      host,
      store,
      createApi({
        currentBranch: 'main',
        getCurrentBranch: () => currentBranch,
        branches: [
          { name: 'main', lastCommitDate: '2024-01-01' },
          { name: 'feature/selected', lastCommitDate: '2024-01-02' },
        ],
        onCheckoutBranch: async (branch) => {
          checkouts.push(branch)
        },
        onPrepareCheckout: async (_projectId, _threadId, _prompt, _choice, _model, baseBranch) => {
          order.push('prepare')
          bases.push(baseBranch)
          return {
            checkoutMode: 'shared',
            choice: 'automatic',
            branch: baseBranch ?? currentBranch,
          }
        },
        onRun: async () => {
          order.push('run')
        },
      }),
    )
    await flush()

    const branchTrigger = host.querySelector<HTMLButtonElement>('.branch-picker-trigger')
    const composer = host.querySelector<HTMLElement>('.prompt-input')
    const submit = host.querySelector<HTMLButtonElement>('.submit-btn')
    assert.ok(branchTrigger)
    assert.ok(composer)
    assert.ok(submit)
    branchTrigger.click()
    await flush()
    const selected = [...host.querySelectorAll<HTMLButtonElement>('.branch-picker-option')].find(
      (button) => button.textContent.includes('feature/selected'),
    )
    assert.ok(selected)
    selected.click()
    await flush()

    // Nothing has happened to the working tree yet — the selection is a
    // statement about the thread that is about to start.
    assert.deepEqual(checkouts, [])
    assert.deepEqual(order, [])

    composer.textContent = 'Start from the selected feature'
    submit.click()
    await flush()

    assert.deepEqual(order, ['prepare', 'run'])
    assert.deepEqual(bases, ['feature/selected'])
    assert.deepEqual(checkouts, [], 'the branch is claimed by the transaction, not the picker')
    assert.equal(getThreadById(store, 'thread-1')?.gitBranch, 'feature/selected')
  })
})

describe('input bar prompt git-state capture', () => {
  it('starts branch and prompt-state reads together for an established checkout', async () => {
    const branch = deferred<string | null>()
    const promptState = deferred<{ startingCommit: string | null; dirty: boolean }>()
    let branchStarted = false
    let promptStateStarted = false
    let runs = 0
    const store = createStore({
      workspaceRoot: '/repo',
      projects: [{ id: 'project-1', name: 'Project', path: '/repo' }],
      activeProjectId: 'project-1',
      activeThreadId: 'thread-1',
      threads: [{ ...thread('main'), messages: [], worktreeChoice: 'automatic' }],
    })
    const host = document.createElement('div')
    document.body.append(host)
    mountInputBar(
      host,
      store,
      createApi({
        currentBranch: 'main',
        readCurrentBranch: () => {
          branchStarted = true
          return branch.promise
        },
        readPromptState: () => {
          promptStateStarted = true
          return promptState.promise
        },
        onRun: async () => {
          runs += 1
        },
      }),
    )
    await settle()

    const composer = host.querySelector<HTMLElement>('.prompt-input')
    const submit = host.querySelector<HTMLButtonElement>('.submit-btn')
    assert.ok(composer)
    assert.ok(submit)
    composer.textContent = 'What changed?'
    submit.click()
    await settle()

    assert.equal(branchStarted, true)
    assert.equal(promptStateStarted, true)
    assert.equal(runs, 0)

    branch.resolve('main')
    promptState.resolve({ startingCommit: 'a'.repeat(40), dirty: true })
    await flush()

    assert.equal(runs, 1)
    const message = store.getState().threads[0]?.messages[0]
    assert.ok(message)
    assert.equal(message.startingCommit, 'a'.repeat(40))
    assert.equal(message.dirty, true)
  })

  it('stamps the sent message with the fetched startingCommit and dirty flag', async () => {
    const store = createStore({
      workspaceRoot: '/repo',
      projects: [{ id: 'project-1', name: 'Project', path: '/repo' }],
      activeProjectId: 'project-1',
      activeThreadId: 'thread-1',
      threads: [{ ...thread('main'), messages: [], worktreeChoice: 'automatic' }],
    })
    const host = document.createElement('div')
    document.body.append(host)
    mountInputBar(
      host,
      store,
      createApi({
        currentBranch: 'main',
        promptState: { startingCommit: 'a'.repeat(40), dirty: true },
      }),
    )
    await settle()

    const composer = host.querySelector<HTMLElement>('.prompt-input')
    const submit = host.querySelector<HTMLButtonElement>('.submit-btn')
    assert.ok(composer)
    assert.ok(submit)
    composer.textContent = 'What changed?'
    submit.click()
    await flush()

    const message = store.getState().threads[0]?.messages[0]
    assert.ok(message)
    assert.equal(message.startingCommit, 'a'.repeat(40))
    assert.equal(message.dirty, true)
  })

  it('stamps a blank thread with the commit of the checkout the transaction prepared', async () => {
    // A picked branch is switched to (or a worktree cut from it) inside
    // prepareCheckout, so the HEAD read before the transaction is the wrong one.
    const beforeSwitch = 'a'.repeat(40)
    const afterSwitch = 'b'.repeat(40)
    let head = beforeSwitch
    const store = createStore({
      workspaceRoot: '/repo',
      projects: [{ id: 'project-1', name: 'Project', path: '/repo' }],
      activeProjectId: 'project-1',
      activeThreadId: 'thread-1',
      threads: [thread()],
    })
    const host = document.createElement('div')
    document.body.append(host)
    mountInputBar(
      host,
      store,
      createApi({
        currentBranch: 'main',
        getPromptState: () => ({ startingCommit: head, dirty: false }),
        onPrepareCheckout: async () => {
          head = afterSwitch
          return { checkoutMode: 'shared', choice: 'automatic', branch: 'release/2026-08' }
        },
      }),
    )
    await settle()

    const composer = host.querySelector<HTMLElement>('.prompt-input')
    const submit = host.querySelector<HTMLButtonElement>('.submit-btn')
    assert.ok(composer)
    assert.ok(submit)
    composer.textContent = 'Start from the release branch'
    submit.click()
    await flush()

    const message = store.getState().threads[0]?.messages[0]
    assert.ok(message)
    assert.equal(message.startingCommit, afterSwitch)
  })

  it('uses a fresh worktree snapshot returned by checkout without a second Git read', async () => {
    const startingCommit = 'c'.repeat(40)
    let promptStateReads = 0
    const store = createStore({
      workspaceRoot: '/repo',
      projects: [{ id: 'project-1', name: 'Project', path: '/repo' }],
      activeProjectId: 'project-1',
      activeThreadId: 'thread-1',
      threads: [thread()],
    })
    const host = document.createElement('div')
    document.body.append(host)
    mountInputBar(
      host,
      store,
      createApi({
        currentBranch: 'main',
        readPromptState: async () => {
          promptStateReads += 1
          return { startingCommit: 'd'.repeat(40), dirty: false }
        },
        onPrepareCheckout: async () => ({
          checkoutMode: 'worktree',
          choice: 'automatic',
          branch: 'copse/fresh-thread1',
          worktree: {
            path: '/worktrees/thread-1',
            branch: 'copse/fresh-thread1',
            baseBranch: 'main',
            baseCommit: startingCommit,
            createdAt: 2,
            seededFromDirtyProject: true,
          },
          promptState: { startingCommit, dirty: true },
        }),
      }),
    )
    await settle()

    const composer = host.querySelector<HTMLElement>('.prompt-input')
    const submit = host.querySelector<HTMLButtonElement>('.submit-btn')
    assert.ok(composer)
    assert.ok(submit)
    composer.textContent = 'Continue from the seeded checkout'
    submit.click()
    await flush()

    const message = store.getState().threads[0]?.messages[0]
    assert.ok(message)
    assert.equal(promptStateReads, 1, 'only the dirty-checkout preflight reads Git')
    assert.equal(message.startingCommit, startingCommit)
    assert.equal(message.dirty, true)
  })

  it('omits startingCommit and leaves dirty false outside a git repository', async () => {
    const store = createStore({
      workspaceRoot: '/repo',
      projects: [{ id: 'project-1', name: 'Project', path: '/repo' }],
      activeProjectId: 'project-1',
      activeThreadId: 'thread-1',
      threads: [{ ...thread('main'), messages: [], worktreeChoice: 'automatic' }],
    })
    const host = document.createElement('div')
    document.body.append(host)
    mountInputBar(
      host,
      store,
      createApi({
        currentBranch: 'main',
        promptState: { startingCommit: null, dirty: false },
      }),
    )
    await settle()

    const composer = host.querySelector<HTMLElement>('.prompt-input')
    const submit = host.querySelector<HTMLButtonElement>('.submit-btn')
    assert.ok(composer)
    assert.ok(submit)
    composer.textContent = 'Hello'
    submit.click()
    await flush()

    const message = store.getState().threads[0]?.messages[0]
    assert.ok(message)
    assert.equal('startingCommit' in message, false)
    assert.equal(message.dirty, false)
  })
})

describe('draft prompt preservation', () => {
  it('switches away from and restores an unsent attachment on an otherwise blank thread', async () => {
    const blank: Thread = {
      id: 'attachment-draft',
      title: 'New Thread',
      status: 'idle',
      messages: [],
      usage: { inputTokens: 0, outputTokens: 0 },
      createdAt: 2,
      updatedAt: 2,
    }
    const other: Thread = {
      ...blank,
      id: 'other',
      title: 'Another thread',
      messages: [{ id: 'u', role: 'user', content: 'another thread', toolCalls: [], createdAt: 1 }],
    }
    const store = createStore({
      workspaceRoot: '/repo',
      projects: [{ id: 'project-1', name: 'Project', path: '/repo' }],
      activeProjectId: 'project-1',
      activeThreadId: blank.id,
      threads: [blank, other],
    })
    const host = document.createElement('div')
    document.body.append(host)
    const input = mountInputBar(host, store, createApi({ currentBranch: 'main' }))
    try {
      const handlers = getPromptAttachmentHandlers()
      assert.ok(handlers)
      handlers.attachImage('data:image/png;base64,abc', 'image/png')
      assert.equal(host.querySelectorAll('.attachment-chips .image-chip').length, 1)
      switchThread(store, other.id)
      assert.ok(store.getState().threads.some((thread) => thread.id === blank.id))
      assert.equal(host.querySelectorAll('.attachment-chips .image-chip').length, 0)
      switchThread(store, blank.id)
      assert.equal(host.querySelectorAll('.attachment-chips .image-chip').length, 1)
    } finally {
      input.unmount()
    }
  })

  it('keeps a drafted blank thread, restores its composer, and opens a fresh blank', async () => {
    const draftText = 'still typing a draft prompt…'
    const blankThread: Thread = {
      id: 'thread-blank',
      title: 'New Thread',
      status: 'idle',
      messages: [],
      usage: { inputTokens: 0, outputTokens: 0 },
      createdAt: 2,
      updatedAt: 2,
    }
    const usedThread: Thread = {
      id: 'thread-used',
      title: 'Used thread',
      status: 'idle',
      messages: [
        {
          id: 'message-used',
          role: 'user',
          content: 'hello from used thread',
          toolCalls: [],
          createdAt: 1,
        },
      ],
      usage: { inputTokens: 0, outputTokens: 0 },
      createdAt: 1,
      updatedAt: 1,
    }
    const store = createStore({
      workspaceRoot: '/repo',
      projects: [{ id: 'project-1', name: 'Project', path: '/repo' }],
      activeProjectId: 'project-1',
      expandedProjectId: 'project-1',
      activeThreadId: blankThread.id,
      threads: [blankThread, usedThread],
    })
    const api = createApi({ currentBranch: 'main' })
    const projectsHost = document.createElement('div')
    const inputHost = document.createElement('div')
    document.body.append(projectsHost, inputHost)
    mountProjectsPane(projectsHost, store, api)
    mountInputBar(inputHost, store, api)
    await settle()

    const composer = inputHost.querySelector<HTMLElement>('.prompt-input')
    assert.ok(composer)
    assert.equal(
      projectsHost.querySelector('.chat-row.selected .chat-title')?.textContent,
      'New Thread',
    )

    composer.textContent = draftText
    composer.dispatchEvent(new Event('input', { bubbles: true }))

    const clickThread = (title: string): void => {
      const row = [...projectsHost.querySelectorAll<HTMLElement>('.chat-row')].find(
        (candidate) => candidate.querySelector('.chat-title')?.textContent === title,
      )
      assert.ok(row, `expected sidebar row ${title}`)
      row.click()
    }

    clickThread('Used thread')
    assert.equal(store.getState().activeThreadId, usedThread.id)
    assert.equal(
      store.getState().threads.find((thread) => thread.id === blankThread.id)?.draftPrompt,
      draftText,
    )
    assert.equal(composer.textContent, '')
    assert.equal(
      store.getState().threads.find((thread) => thread.id === usedThread.id)?.messages[0]?.content,
      'hello from used thread',
    )

    clickThread('New Thread')
    assert.equal(store.getState().activeThreadId, blankThread.id)
    assert.equal(composer.textContent, draftText)

    const newThreadButton = projectsHost.querySelector<HTMLButtonElement>('.project-new-thread-btn')
    assert.ok(newThreadButton)
    newThreadButton.click()

    assert.equal(store.getState().threads.length, 3)
    assert.notEqual(store.getState().activeThreadId, blankThread.id)
    assert.equal(composer.textContent, '')
    assert.equal(
      store.getState().threads.filter((thread) => thread.title === 'New Thread').length,
      2,
    )

    // All three fit inside one sidebar page, so they are all listed and no
    // "Show more" appears (the window only pages past SIDEBAR_THREADS_PAGE_SIZE).
    assert.equal(projectsHost.querySelectorAll('.chats-list .chat-row').length, 3)
    assert.equal(projectsHost.querySelector('.chats-show-more'), null)
  })
})

describe('externally cleared draft', () => {
  it('empties the composer when an automation consumes the active thread draft', async () => {
    // A cron automation creates its thread with the scheduled prompt as the
    // draft, then clears that draft once it dispatches the run. The user is
    // already looking at the thread, so no thread switch happens — without a
    // `thread_draft_changed` subscription the sent prompt stays in the composer
    // and the next Enter sends it a second time.
    const scheduled: Thread = {
      id: 'thread-automation',
      title: 'CI review',
      status: 'idle',
      messages: [],
      usage: { inputTokens: 0, outputTokens: 0 },
      draftPrompt: 'Review CI and report any failures.',
      createdAt: 1,
      updatedAt: 1,
    }
    const existing: Thread = {
      id: 'thread-existing',
      title: 'Existing',
      status: 'idle',
      messages: [],
      usage: { inputTokens: 0, outputTokens: 0 },
      createdAt: 1,
      updatedAt: 1,
    }
    const store = createStore({
      workspaceRoot: '/repo',
      projects: [{ id: 'project-1', name: 'Project', path: '/repo' }],
      activeProjectId: 'project-1',
      activeThreadId: existing.id,
      threads: [existing],
    })
    const host = document.createElement('div')
    document.body.append(host)
    mountInputBar(host, store, createApi({ currentBranch: 'main' }))
    await settle()

    // Selecting the automation's thread loads its draft into the composer, the
    // same way clicking the sidebar row does.
    store.setState({ threads: [scheduled, existing], activeThreadId: scheduled.id })
    await settle()

    const composer = host.querySelector<HTMLElement>('.prompt-input')
    assert.ok(composer)
    assert.equal(composer.textContent, 'Review CI and report any failures.')

    setThreadDraftPrompt(store, scheduled.id, '')
    await settle()

    assert.equal(composer.textContent, '')
  })

  it('leaves the composer alone when the draft change is its own autosave', async () => {
    const blank: Thread = {
      id: 'thread-blank',
      title: 'New Thread',
      status: 'idle',
      messages: [],
      usage: { inputTokens: 0, outputTokens: 0 },
      createdAt: 1,
      updatedAt: 1,
    }
    const store = createStore({
      workspaceRoot: '/repo',
      projects: [{ id: 'project-1', name: 'Project', path: '/repo' }],
      activeProjectId: 'project-1',
      activeThreadId: blank.id,
      threads: [blank],
    })
    const host = document.createElement('div')
    document.body.append(host)
    mountInputBar(host, store, createApi({ currentBranch: 'main' }))
    await settle()

    const composer = host.querySelector<HTMLElement>('.prompt-input')
    assert.ok(composer)
    composer.textContent = 'half a thought'
    composer.dispatchEvent(new Event('input', { bubbles: true }))
    setThreadDraftPrompt(store, blank.id, 'half a thought')
    await settle()

    assert.equal(composer.textContent, 'half a thought')
  })
})

describe('input bar model recents', () => {
  it('shows the current model first, followed by distinct thread models ordered by last use', async () => {
    const active: Thread = {
      ...thread(),
      id: 'thread-active',
      model: 'gpt-5.6-sol',
      updatedAt: 1,
    }
    const newest: Thread = {
      ...thread(),
      id: 'thread-newest',
      model: 'claude-opus-5-5',
      updatedAt: 3,
    }
    const older: Thread = {
      ...thread(),
      id: 'thread-older',
      model: 'claude-haiku-4-5',
      updatedAt: 2,
    }
    const duplicate: Thread = {
      ...thread(),
      id: 'thread-duplicate',
      model: 'claude-opus-5-5',
      updatedAt: 0,
    }
    const store = createStore({
      workspaceRoot: '/repo',
      projects: [{ id: 'project-1', name: 'Project', path: '/repo' }],
      activeProjectId: 'project-1',
      activeThreadId: active.id,
      threads: [active, newest, older, duplicate],
    })
    const host = document.createElement('div')
    document.body.append(host)
    mountInputBar(host, store, createApi({ currentBranch: 'main' }))
    await flush()

    const trigger = host.querySelector<HTMLButtonElement>('.model-picker-trigger')
    assert.ok(trigger)
    trigger.click()

    const recentLabels = [...host.querySelectorAll<HTMLElement>('.model-picker-option')].map(
      (option) => option.textContent.split(': ')[0],
    )
    assert.deepEqual(recentLabels, ['GPT-5.6 Sol', 'Claude Opus 5.5', 'Claude Haiku 4.5'])
  })

  it('records a user-attributed event when the footer picker commits a model', async () => {
    const active: Thread = {
      ...thread(),
      id: 'thread-active',
      model: 'gpt-5.6-sol',
      updatedAt: 1,
    }
    const recent: Thread = {
      ...thread(),
      id: 'thread-recent',
      model: 'claude-haiku-4-5',
      updatedAt: 2,
    }
    const calls: unknown[][] = []
    const store = createStore({
      workspaceRoot: '/repo',
      projects: [{ id: 'project-1', name: 'Project', path: '/repo' }],
      activeProjectId: 'project-1',
      activeThreadId: active.id,
      threads: [active, recent],
    })
    const host = document.createElement('div')
    document.body.append(host)
    mountInputBar(
      host,
      store,
      createApi({
        currentBranch: 'main',
        onRecordModelSelection: async (...args) => {
          calls.push(args)
          return {
            id: 'selection-1',
            recordedAt: 10,
            by: 'user',
            from: 'gpt-5.6-sol',
            to: 'claude-haiku-4-5',
          }
        },
      }),
    )
    await flush()

    host.querySelector<HTMLButtonElement>('.model-picker-trigger')?.click()
    const option = host.querySelector<HTMLButtonElement>(
      '.model-picker-option[data-value="claude-haiku-4-5"]',
    )
    assert.ok(option)
    option.click()
    await settle()

    assert.deepEqual(calls, [
      ['project-1', 'thread-active', 'user', 'gpt-5.6-sol', 'claude-haiku-4-5'],
    ])
    assert.equal(
      store.getState().threads.find((candidate) => candidate.id === active.id)?.model,
      'claude-haiku-4-5',
    )
  })
})

/** A thread with one persisted message, which is what makes it exportable. */
function exportableThread(): Thread {
  const populated = thread()
  populated.messages = [
    {
      id: 'message-1',
      role: 'user',
      content: 'A persisted message makes this thread exportable.',
      toolCalls: [],
      createdAt: 1,
    },
  ]
  return populated
}

describe('input bar developer diagnostics', () => {
  it('hides diagnostics by default and reveals them in Developer mode', async () => {
    const populated = exportableThread()
    const store = createStore({
      workspaceRoot: '/repo',
      projects: [{ id: 'project-1', name: 'Project', path: '/repo' }],
      activeProjectId: 'project-1',
      activeThreadId: populated.id,
      threads: [populated],
    })
    const host = document.createElement('div')
    document.body.append(host)
    mountInputBar(host, store, createApi({ currentBranch: 'main', containerRunsEnabled: true }))
    await flush()

    const overflow = host.querySelector<HTMLElement>('.footer-overflow')
    const trigger = host.querySelector<HTMLButtonElement>('.footer-overflow-trigger')
    assert.ok(overflow)
    assert.ok(trigger)
    assert.equal(overflow.hidden, false)
    trigger.click()
    // The two trace exits stay out in the open: someone whose thread just went
    // wrong is not going to have found a developer setting first.
    assert.deepEqual(
      Array.from(host.querySelectorAll('.footer-overflow-item')).map((item) =>
        item.textContent.trim(),
      ),
      [
        'Enable Guarded YOLO',
        'Run unattended in a container…',
        'Debug trace',
        'Create follow-up thread',
        'Share trace',
      ],
    )

    store.setState({ developerMode: true })
    store.emit('settings_changed')
    assert.equal(overflow.hidden, false)
    trigger.click()
    assert.deepEqual(
      Array.from(host.querySelectorAll('.footer-overflow-item')).map((item) =>
        item.textContent.trim(),
      ),
      [
        'Enable Guarded YOLO',
        'Run unattended in a container…',
        'Copy thread ID',
        'Export conversation (JSONL)',
        'Export thread folder (ZIP)',
        'Debug trace',
        'Create follow-up thread',
        'Share trace',
      ],
    )

    store.setState({ developerMode: false })
    store.emit('settings_changed')
    assert.equal(overflow.hidden, false)
    trigger.click()
    assert.deepEqual(
      Array.from(host.querySelectorAll('.footer-overflow-item')).map((item) =>
        item.textContent.trim(),
      ),
      [
        'Enable Guarded YOLO',
        'Run unattended in a container…',
        'Debug trace',
        'Create follow-up thread',
        'Share trace',
      ],
    )
  })
})

describe('input bar debug trace', () => {
  function clickOverflowItem(host: HTMLElement, label: string): void {
    const trigger = host.querySelector<HTMLButtonElement>('.footer-overflow-trigger')
    assert.ok(trigger)
    trigger.click()
    const item = Array.from(host.querySelectorAll<HTMLButtonElement>('.footer-overflow-item')).find(
      (candidate) => candidate.textContent.trim() === label,
    )
    assert.ok(item, `overflow menu offers "${label}"`)
    item.click()
  }

  it('opens a new thread holding the zipped trace and an unsent diagnosis prompt', async () => {
    const populated = exportableThread()
    const exported: string[] = []
    const attached: { threadId: string; name: string; bytes: number }[] = []
    let runs = 0
    const store = createStore({
      workspaceRoot: '/repo',
      projects: [{ id: 'project-1', name: 'Project', path: '/repo' }],
      activeProjectId: 'project-1',
      activeThreadId: populated.id,
      threads: [populated],
    })
    const host = document.createElement('div')
    document.body.append(host)
    mountInputBar(
      host,
      store,
      createApi({
        currentBranch: 'main',
        onRun: async (): Promise<void> => {
          runs += 1
        },
        onExportArchive: (_projectId, threadId) => exported.push(threadId),
        onAttachArchive: (_projectId, threadId, name, bytes) => {
          attached.push({ threadId, name, bytes: bytes?.byteLength ?? 0 })
        },
      }),
    )
    await settle()

    clickOverflowItem(host, 'Debug trace')
    await flush()

    // The trace zipped is the thread the user was reading.
    assert.deepEqual(exported, [populated.id])

    const { activeThreadId, threads } = store.getState()
    assert.notEqual(activeThreadId, populated.id, 'the debug thread is a new, active thread')
    const debugThread = threads.find((candidate) => candidate.id === activeThreadId)
    assert.ok(debugThread)
    assert.equal(debugThread.title, 'Debug: Test thread')
    assert.equal(debugThread.messages.length, 0, 'nothing is sent on the user’s behalf')
    assert.equal(runs, 0, 'no agent run is dispatched')
    assert.match(debugThread.draftPrompt ?? '', /thread-1/)
    assert.match(debugThread.draftPrompt ?? '', /Copse version: 1\.2\.3/)
    assert.match(debugThread.draftPrompt ?? '', /Build commit: 0123456789abcdef/)
    assert.match(debugThread.draftPrompt ?? '', /OBSERVED.*CODE-VERIFIED.*INFERRED.*UNKNOWN/)

    // The prompt is sitting in the composer, waiting to be added to and sent.
    const composer = host.querySelector<HTMLElement>('.prompt-input')
    assert.ok(composer)
    assert.match(composer.textContent, /Something went wrong in another Copse thread/)
    assert.match(composer.textContent, /What I saw:/)

    // ...with the archive stored under the *new* thread, so it lives as long as
    // the conversation about it does, and survives deleting the original.
    assert.equal(attached.length, 1)
    const [stored] = attached
    assert.ok(stored)
    assert.equal(stored.threadId, debugThread.id)
    assert.match(stored.name, /\.zip$/)
    assert.equal(stored.bytes, 4, 'the exported bytes reach the store intact')
    const chip = host.querySelector<HTMLElement>('.attachment-chips .archive-chip')
    assert.ok(chip, 'the trace shows as an archive chip on the new thread')
    assert.match(chip.textContent, /\.zip/)
  })

  it('leaves the user where they were when the export fails', async () => {
    const populated = exportableThread()
    const store = createStore({
      workspaceRoot: '/repo',
      projects: [{ id: 'project-1', name: 'Project', path: '/repo' }],
      activeProjectId: 'project-1',
      activeThreadId: populated.id,
      threads: [populated],
    })
    const host = document.createElement('div')
    document.body.append(host)
    const base = createApi({ currentBranch: 'main' })
    mountInputBar(host, store, {
      ...base,
      threads: {
        ...base.threads,
        exportArchive: () => Promise.reject(new Error('store is gone')),
      },
    })
    await settle()

    clickOverflowItem(host, 'Debug trace')
    await flush()

    assert.equal(store.getState().activeThreadId, populated.id)
    assert.equal(store.getState().threads.length, 1, 'no empty thread is left behind')
  })
})

describe('input bar branch mismatch warning', () => {
  for (const change of [
    'switch chat',
    'away and back',
    'replace warning',
    'edit draft',
    'attach file',
    'unmount',
  ] as const) {
    it(`does not resume an old Continue here action after ${change}`, async () => {
      const status = deferred<Awaited<ReturnType<ApiClient['git']['branchStatus']>>>()
      const runs: string[] = []
      const store = createStore({
        workspaceRoot: '/repo',
        projects: [{ id: 'project-1', name: 'Project', path: '/repo' }],
        activeProjectId: 'project-1',
        activeThreadId: 'thread-1',
        threads: [
          { ...thread('feature/first'), draftPrompt: 'First draft' },
          { ...thread('main'), id: 'thread-2', draftPrompt: 'Other unsent draft' },
        ],
      })
      const api = createApi({
        currentBranch: 'main',
        onRun: async (_projectId, threadId) => {
          runs.push(threadId)
        },
      })
      const host = document.createElement('div')
      document.body.append(host)
      const bar = mountInputBar(host, store, {
        ...api,
        git: {
          ...api.git,
          branchStatus: (projectId, threadId, forBranch) =>
            forBranch === undefined
              ? status.promise
              : api.git.branchStatus(projectId, threadId, forBranch),
        },
      })
      let mounted = true
      try {
        await flush()
        const submit = host.querySelector<HTMLButtonElement>('.submit-btn')
        const warning = host.querySelector<HTMLElement>('.composer-branch-warning')
        const continueHere = host.querySelector<HTMLButtonElement>('.composer-branch-continue-btn')
        const composer = host.querySelector<HTMLElement>('.prompt-input')
        assert.ok(submit && warning && continueHere && composer)
        composer.textContent = 'First draft'
        submit.click()
        await flush()
        assert.equal(warning.hidden, false)
        continueHere.click()

        switch (change) {
          case 'switch chat':
            switchThread(store, 'thread-2')
            break
          case 'away and back':
            switchThread(store, 'thread-2')
            switchThread(store, 'thread-1')
            break
          case 'replace warning':
            submit.click()
            await flush()
            break
          case 'edit draft':
            composer.textContent = 'A newer unsent draft'
            composer.dispatchEvent(new Event('input', { bubbles: true }))
            break
          case 'attach file': {
            const attachments = getPromptAttachmentHandlers()
            assert.ok(attachments)
            attachments.attachFile({ path: 'notes.md', content: 'New unsent context' })
            break
          }
          case 'unmount':
            bar.unmount()
            mounted = false
            break
        }
        const draft = composer.textContent
        const hidden = warning.hidden
        status.resolve({ currentBranch: 'main', pr: null })
        await flush()

        assert.deepEqual(runs, [], 'a stale confirmation must not start any chat')
        assert.equal(composer.textContent, draft, 'the current draft stays unsent')
        assert.equal(warning.hidden, hidden, 'the current warning is not cleared')
        assert.equal(getThreadById(store, 'thread-1')?.gitBranch, 'feature/first')
      } finally {
        if (mounted) bar.unmount()
      }
    })
  }

  it('does not briefly hide another chat warning when the old branch lookup finishes', async () => {
    const status = deferred<Awaited<ReturnType<ApiClient['git']['branchStatus']>>>()
    const store = createStore({
      workspaceRoot: '/repo',
      projects: [{ id: 'project-1', name: 'Project', path: '/repo' }],
      activeProjectId: 'project-1',
      activeThreadId: 'thread-1',
      threads: [
        { ...thread('feature/first'), draftPrompt: 'First draft' },
        { ...thread('feature/second'), id: 'thread-2', draftPrompt: 'Other unsent draft' },
      ],
    })
    const api = createApi({ currentBranch: 'main' })
    const host = document.createElement('div')
    document.body.append(host)
    const bar = mountInputBar(host, store, {
      ...api,
      git: {
        ...api.git,
        branchStatus: (projectId, threadId, forBranch) =>
          forBranch === undefined
            ? status.promise
            : api.git.branchStatus(projectId, threadId, forBranch),
      },
    })
    const mutations: MutationRecord[] = []
    const observer = new MutationObserver((records) => mutations.push(...records))
    try {
      await flush()
      const submit = host.querySelector<HTMLButtonElement>('.submit-btn')
      const warning = host.querySelector<HTMLElement>('.composer-branch-warning')
      const continueHere = host.querySelector<HTMLButtonElement>('.composer-branch-continue-btn')
      const composer = host.querySelector<HTMLElement>('.prompt-input')
      assert.ok(submit && warning && continueHere && composer)
      composer.textContent = 'First draft'
      submit.click()
      await flush()
      continueHere.click()
      switchThread(store, 'thread-2')
      submit.click()
      await flush()
      assert.equal(warning.hidden, false)
      assert.match(warning.textContent, /feature\/second/)
      observer.observe(warning, { attributes: true, attributeFilter: ['hidden'] })

      status.resolve({ currentBranch: 'main', pr: null })
      await flush()

      assert.equal(mutations.length, 0, 'the other chat warning must stay visible throughout')
      assert.equal(warning.hidden, false)
      assert.equal(composer.textContent, 'Other unsent draft')
    } finally {
      observer.disconnect()
      bar.unmount()
    }
  })

  for (const outcome of ['resolve', 'reject', 'stale rejection'] as const) {
    it(`keeps the current Continue here ${outcome} behavior`, async () => {
      const status = deferred<Awaited<ReturnType<ApiClient['git']['branchStatus']>>>()
      const runs: string[] = []
      const store = createStore({
        workspaceRoot: '/repo',
        projects: [{ id: 'project-1', name: 'Project', path: '/repo' }],
        activeProjectId: 'project-1',
        activeThreadId: 'thread-1',
        threads: [
          { ...thread('feature/first'), draftPrompt: 'First draft' },
          { ...thread('main'), id: 'thread-2', draftPrompt: 'Other unsent draft' },
        ],
      })
      const api = createApi({
        currentBranch: 'main',
        onRun: async (_projectId, threadId) => {
          runs.push(threadId)
        },
      })
      const host = document.createElement('div')
      document.body.append(host)
      const bar = mountInputBar(host, store, {
        ...api,
        git: {
          ...api.git,
          branchStatus: (projectId, threadId, forBranch) =>
            forBranch === undefined
              ? status.promise
              : api.git.branchStatus(projectId, threadId, forBranch),
        },
      })
      try {
        await flush()
        const submit = host.querySelector<HTMLButtonElement>('.submit-btn')
        const continueHere = host.querySelector<HTMLButtonElement>('.composer-branch-continue-btn')
        const composer = host.querySelector<HTMLElement>('.prompt-input')
        assert.ok(submit && continueHere && composer)
        composer.textContent = 'First draft'
        submit.click()
        await flush()
        continueHere.click()
        if (outcome === 'stale rejection') switchThread(store, 'thread-2')
        if (outcome === 'resolve') status.resolve({ currentBranch: 'main', pr: null })
        else status.reject(new Error('Branch lookup failed'))
        await flush()

        if (outcome === 'resolve') {
          assert.deepEqual(runs, ['thread-1'])
          assert.equal(getThreadById(store, 'thread-1')?.gitBranch, 'main')
          assert.equal(composer.textContent, '')
        } else if (outcome === 'reject') {
          assert.deepEqual(runs, [])
          assert.equal(composer.textContent, 'First draft')
          assert.match(document.body.textContent, /Failed to read the current branch/)
        } else {
          assert.deepEqual(runs, [])
          assert.equal(composer.textContent, 'Other unsent draft')
          assert.doesNotMatch(document.body.textContent, /Failed to read the current branch/)
        }
      } finally {
        bar.unmount()
      }
    })
  }

  for (const outcome of ['success', 'error'] as const) {
    for (const change of [
      'switch chat',
      'away and back',
      'replace warning',
      'other checkout',
      'unmount',
    ] as const) {
      it(`keeps a late checkout ${outcome} from changing feedback after ${change}`, async () => {
        const checkout = deferred<undefined>()
        const otherCheckout = deferred<undefined>()
        const checkouts: string[] = []
        const runs: string[] = []
        let branchRefreshes = 0
        const store = createStore({
          workspaceRoot: '/repo',
          projects: [{ id: 'project-1', name: 'Project', path: '/repo' }],
          activeProjectId: 'project-1',
          activeThreadId: 'thread-1',
          threads: [
            { ...thread('feature/first'), draftPrompt: 'First draft' },
            { ...thread('feature/second'), id: 'thread-2', draftPrompt: 'Other unsent draft' },
          ],
        })
        store.on('git_branch_changed', () => {
          branchRefreshes++
        })
        const host = document.createElement('div')
        document.body.append(host)
        const bar = mountInputBar(
          host,
          store,
          createApi({
            currentBranch: 'main',
            onCheckoutBranch: (branch) => {
              checkouts.push(branch)
              return branch === 'feature/first' ? checkout.promise : otherCheckout.promise
            },
            onRun: async (_projectId, threadId) => {
              runs.push(threadId)
            },
          }),
        )
        let mounted = true
        try {
          await flush()
          const submit = host.querySelector<HTMLButtonElement>('.submit-btn')
          const warning = host.querySelector<HTMLElement>('.composer-branch-warning')
          const checkoutButton = host.querySelector<HTMLButtonElement>(
            '.composer-branch-checkout-btn',
          )
          const composer = host.querySelector<HTMLElement>('.prompt-input')
          assert.ok(submit && warning && checkoutButton && composer)
          composer.textContent = 'First draft'
          submit.click()
          await flush()
          assert.equal(warning.hidden, false)
          checkoutButton.click()
          assert.equal(checkoutButton.disabled, true)
          assert.deepEqual(checkouts, ['feature/first'])

          switch (change) {
            case 'switch chat':
              switchThread(store, 'thread-2')
              submit.click()
              await flush()
              assert.equal(warning.hidden, false)
              assert.match(warning.textContent, /feature\/second/)
              break
            case 'away and back':
              switchThread(store, 'thread-2')
              switchThread(store, 'thread-1')
              submit.click()
              await flush()
              assert.equal(warning.hidden, false)
              break
            case 'replace warning':
              submit.click()
              await flush()
              assert.equal(warning.hidden, false)
              break
            case 'other checkout':
              switchThread(store, 'thread-2')
              submit.click()
              await flush()
              checkoutButton.click()
              assert.deepEqual(checkouts, ['feature/first', 'feature/second'])
              assert.equal(checkoutButton.disabled, true)
              break
            case 'unmount':
              bar.unmount()
              mounted = false
              break
          }
          const draft = composer.textContent
          const currentWarning = warning.outerHTML
          const currentWarningText = warning.textContent
          if (outcome === 'success') checkout.resolve(undefined)
          else checkout.reject(new Error('Original checkout failed'))
          await flush()

          assert.equal(
            branchRefreshes,
            outcome === 'success' ? 1 : 0,
            'successful Git work still refreshes',
          )
          assert.deepEqual(runs, [], 'checkout completion must not submit any draft')
          assert.equal(composer.textContent, draft, 'the current draft stays unsent')
          if (change === 'replace warning') {
            assert.equal(warning.hidden, false, 'the replacement warning remains visible')
            assert.equal(
              warning.textContent,
              currentWarningText.replace('Checking out...', 'Check out'),
              'only the completed operation busy indicator changes',
            )
            assert.equal(checkoutButton.disabled, false, 'the replaced warning must not stay busy')
            assert.equal(
              host.querySelector<HTMLButtonElement>('.composer-branch-continue-btn')?.disabled,
              false,
            )
          } else {
            assert.equal(
              warning.outerHTML,
              currentWarning,
              'the current warning and busy controls stay owned',
            )
          }
          assert.equal(
            document.querySelector('.toast')?.textContent ?? '',
            '',
            'stale feedback must not appear in another context',
          )
        } finally {
          otherCheckout.resolve(undefined)
          await flush()
          if (mounted) bar.unmount()
        }
      })
    }

    for (const editDraft of [false, true]) {
      it(`keeps current checkout ${outcome} feedback${editDraft ? ' after editing the draft' : ''}`, async () => {
        const checkout = deferred<undefined>()
        const runs: string[] = []
        let branchRefreshes = 0
        const store = createStore({
          workspaceRoot: '/repo',
          projects: [{ id: 'project-1', name: 'Project', path: '/repo' }],
          activeProjectId: 'project-1',
          activeThreadId: 'thread-1',
          threads: [{ ...thread('feature/first'), draftPrompt: 'First draft' }],
        })
        store.on('git_branch_changed', () => {
          branchRefreshes++
        })
        const host = document.createElement('div')
        document.body.append(host)
        const bar = mountInputBar(
          host,
          store,
          createApi({
            currentBranch: 'main',
            onCheckoutBranch: () => checkout.promise,
            onRun: async (_projectId, threadId) => {
              runs.push(threadId)
            },
          }),
        )
        try {
          await flush()
          const submit = host.querySelector<HTMLButtonElement>('.submit-btn')
          const warning = host.querySelector<HTMLElement>('.composer-branch-warning')
          const checkoutButton = host.querySelector<HTMLButtonElement>(
            '.composer-branch-checkout-btn',
          )
          const composer = host.querySelector<HTMLElement>('.prompt-input')
          assert.ok(submit && warning && checkoutButton && composer)
          composer.textContent = 'First draft'
          submit.click()
          await flush()
          checkoutButton.click()
          assert.equal(checkoutButton.disabled, true)
          if (editDraft) {
            composer.textContent = 'Edited while checkout was pending'
            composer.dispatchEvent(new Event('input', { bubbles: true }))
            await flush()
          }
          const draft = composer.textContent
          if (outcome === 'success') checkout.resolve(undefined)
          else checkout.reject(new Error('Current checkout failed'))
          await flush()

          assert.deepEqual(runs, [])
          assert.equal(composer.textContent, draft)
          assert.equal(checkoutButton.disabled, false)
          assert.equal(branchRefreshes, outcome === 'success' ? 1 : 0)
          if (outcome === 'success') {
            assert.equal(warning.hidden, true)
            assert.match(
              document.querySelector('.toast')?.textContent ?? '',
              /Checked out feature\/first/,
            )
          } else {
            assert.equal(warning.hidden, false)
            assert.match(warning.textContent, /feature\/first/)
            assert.equal(checkoutButton.textContent, 'Check out')
            assert.match(
              document.querySelector('.toast-error')?.textContent ?? '',
              /Current checkout failed/,
            )
          }
        } finally {
          bar.unmount()
        }
      })
    }
  }

  it('checks the local branch without waiting for pull-request status', async () => {
    let runs = 0
    const store = createStore({
      workspaceRoot: '/repo',
      projects: [{ id: 'project-1', name: 'Project', path: '/repo' }],
      activeProjectId: 'project-1',
      activeThreadId: 'thread-1',
      threads: [thread('feature/thread-branch')],
    })
    const host = document.createElement('div')
    document.body.append(host)
    mountInputBar(
      host,
      store,
      createApi({
        currentBranch: 'feature/thread-branch',
        branchStatusCurrentBranch: 'main',
        onRun: async () => {
          runs += 1
        },
      }),
    )
    await settle()

    const composer = host.querySelector<HTMLElement>('.prompt-input')
    const submitBtn = host.querySelector<HTMLButtonElement>('.submit-btn')
    assert.ok(composer)
    assert.ok(submitBtn)
    composer.textContent = 'Continue'
    submitBtn.click()
    await flush()

    assert.equal(runs, 1)
  })

  it('does not block submit when an isolated worktree binds a different branch', async () => {
    let runs = 0
    const store = createStore({
      workspaceRoot: '/repo',
      projects: [{ id: 'project-1', name: 'Project', path: '/repo' }],
      activeProjectId: 'project-1',
      activeThreadId: 'thread-1',
      threads: [
        {
          ...thread('copse/first-message'),
          worktreeChoice: 'worktree',
          worktree: {
            path: '/worktrees/thread-1',
            branch: 'copse/first-message',
            baseBranch: 'main',
            baseCommit: 'a'.repeat(40),
            createdAt: 2,
            seededFromDirtyProject: false,
          },
        },
      ],
    })
    const host = document.createElement('div')
    document.body.append(host)
    mountInputBar(
      host,
      store,
      createApi({
        currentBranch: 'main',
        onRun: async () => {
          runs += 1
        },
      }),
    )
    await settle()

    const composer = host.querySelector<HTMLElement>('.prompt-input')
    const submitBtn = host.querySelector<HTMLButtonElement>('.submit-btn')
    assert.ok(composer)
    assert.ok(submitBtn)
    composer.textContent = 'Follow up in the worktree'
    submitBtn.click()
    // `flush`, not `settle`: submit resolves the skill *and* agent catalogs
    // before dispatching, so the run is a macrotask away rather than a fixed
    // number of microtask ticks.
    await flush()

    assert.equal(runs, 1)
    const warning = host.querySelector<HTMLElement>('.composer-branch-warning')
    assert.ok(warning)
    assert.equal(warning.hidden, true)
  })

  it('shows an inline checkout action instead of native validation', async () => {
    let checkedOutBranch: string | null = null
    let branchRefreshes = 0
    const store = createStore({
      workspaceRoot: '/repo',
      activeProjectId: 'project-1',
      activeThreadId: 'thread-1',
      threads: [thread('feature/thread-branch')],
    })
    store.on('git_branch_changed', () => {
      branchRefreshes += 1
    })
    const host = document.createElement('div')
    document.body.append(host)

    mountInputBar(
      host,
      store,
      createApi({
        currentBranch: 'main',
        onCheckoutBranch: async (branch) => {
          checkedOutBranch = branch
        },
      }),
    )
    await settle()

    const composer = host.querySelector<HTMLElement>('.prompt-input')
    assert.ok(composer)
    composer.textContent = 'Continue'
    const submitBtn = host.querySelector<HTMLButtonElement>('.submit-btn')
    assert.ok(submitBtn)
    submitBtn.click()
    await settle()

    const warning = host.querySelector<HTMLElement>('.composer-branch-warning')
    assert.ok(warning)
    assert.equal(warning.hidden, false)
    assert.match(warning.textContent, /This thread is for branch "feature\/thread-branch"/)

    const checkoutBtn = host.querySelector<HTMLButtonElement>('.composer-branch-checkout-btn')
    assert.ok(checkoutBtn)
    checkoutBtn.click()
    await settle()

    assert.equal(checkedOutBranch, 'feature/thread-branch')
    assert.equal(branchRefreshes, 1)
    assert.equal(warning.hidden, true)
  })
})

describe('input bar dirty checkout warning', () => {
  it('warns instead of sending when the first prompt would land on a dirty shared checkout', async () => {
    const order: string[] = []
    const store = createStore({
      workspaceRoot: '/repo',
      projects: [{ id: 'project-1', name: 'Project', path: '/repo' }],
      activeProjectId: 'project-1',
      activeThreadId: 'thread-1',
      threads: [thread()],
    })
    const host = document.createElement('div')
    document.body.append(host)
    mountInputBar(
      host,
      store,
      createApi({
        currentBranch: 'main',
        promptState: { startingCommit: 'a'.repeat(40), dirty: true },
        onPrepareCheckout: async () => {
          order.push('prepare')
          return { checkoutMode: 'shared', choice: 'automatic', branch: 'main' }
        },
        onRun: async () => {
          order.push('run')
        },
      }),
    )
    await settle()

    const composer = host.querySelector<HTMLElement>('.prompt-input')
    const submit = host.querySelector<HTMLButtonElement>('.submit-btn')
    assert.ok(composer)
    assert.ok(submit)
    composer.textContent = 'Refactor the parser'
    submit.click()
    await flush()

    assert.deepEqual(order, [])
    assert.equal(store.getState().threads[0]?.messages.length, 0)
    const warning = host.querySelector<HTMLElement>('.composer-dirty-warning')
    assert.ok(warning)
    assert.equal(warning.hidden, false)
    assert.match(warning.textContent, /uncommitted changes/)
  })

  it('discards a dirty result when the active composer switches threads', async () => {
    const promptState = deferred<{ startingCommit: string | null; dirty: boolean }>()
    let runs = 0
    const first = thread()
    const second: Thread = { ...thread(), id: 'thread-2', title: 'Second' }
    const store = createStore({
      workspaceRoot: '/repo',
      projects: [{ id: 'project-1', name: 'Project', path: '/repo' }],
      activeProjectId: 'project-1',
      activeThreadId: 'thread-1',
      threads: [first, second],
    })
    const host = document.createElement('div')
    document.body.append(host)
    mountInputBar(
      host,
      store,
      createApi({
        currentBranch: 'main',
        readPromptState: () => promptState.promise,
        onRun: async () => {
          runs += 1
        },
      }),
    )
    await settle()

    const composer = host.querySelector<HTMLElement>('.prompt-input')
    const submit = host.querySelector<HTMLButtonElement>('.submit-btn')
    assert.ok(composer)
    assert.ok(submit)
    composer.textContent = 'Prompt for the first thread'
    submit.click()
    await flush()

    store.setState({ activeThreadId: 'thread-2' })
    await flush()
    composer.textContent = 'Draft for the second thread'
    composer.dispatchEvent(new Event('input', { bubbles: true }))
    promptState.resolve({ startingCommit: 'a'.repeat(40), dirty: true })
    await flush()

    const warning = host.querySelector<HTMLElement>('.composer-dirty-warning')
    assert.ok(warning)
    assert.equal(warning.hidden, true)
    assert.equal(composer.textContent, 'Draft for the second thread')
    assert.equal(runs, 0)
    assert.equal(store.getState().threads[0]?.messages.length, 0)
    assert.equal(store.getState().threads[1]?.messages.length, 0)
  })

  it('lets "Use an isolated worktree" switch the checkout mode and send', async () => {
    const order: string[] = []
    const choices: string[] = []
    const store = createStore({
      workspaceRoot: '/repo',
      projects: [{ id: 'project-1', name: 'Project', path: '/repo' }],
      activeProjectId: 'project-1',
      activeThreadId: 'thread-1',
      threads: [thread()],
    })
    const host = document.createElement('div')
    document.body.append(host)
    mountInputBar(
      host,
      store,
      createApi({
        currentBranch: 'main',
        promptState: { startingCommit: 'a'.repeat(40), dirty: true },
        onPrepareCheckout: async (_projectId, _threadId, _prompt, choice) => {
          choices.push(choice)
          order.push('prepare')
          return {
            checkoutMode: 'worktree',
            choice: 'worktree',
            branch: 'copse/first-message',
            worktree: {
              path: '/worktrees/thread-1',
              branch: 'copse/first-message',
              baseBranch: 'main',
              baseCommit: 'a'.repeat(40),
              createdAt: 2,
              seededFromDirtyProject: false,
            },
          }
        },
        onRun: async () => {
          order.push('run')
        },
      }),
    )
    await settle()

    const composer = host.querySelector<HTMLElement>('.prompt-input')
    const submit = host.querySelector<HTMLButtonElement>('.submit-btn')
    assert.ok(composer)
    assert.ok(submit)
    composer.textContent = 'Refactor the parser'
    submit.click()
    await flush()

    const useWorktree = host.querySelector<HTMLButtonElement>('.composer-dirty-worktree-btn')
    assert.ok(useWorktree)
    useWorktree.click()
    await flush()

    assert.deepEqual(choices, ['worktree'])
    assert.deepEqual(order, ['prepare', 'run'])
    const warning = host.querySelector<HTMLElement>('.composer-dirty-warning')
    assert.ok(warning)
    assert.equal(warning.hidden, true)
    const prepared = store.getState().threads[0]
    assert.ok(prepared)
    assert.equal(prepared.worktreeChoice, 'worktree')
    assert.equal(prepared.messages[0]?.content, 'Refactor the parser')
  })

  it('lets "Send anyway" send on the shared checkout', async () => {
    const order: string[] = []
    const choices: string[] = []
    const store = createStore({
      workspaceRoot: '/repo',
      projects: [{ id: 'project-1', name: 'Project', path: '/repo' }],
      activeProjectId: 'project-1',
      activeThreadId: 'thread-1',
      threads: [thread()],
    })
    const host = document.createElement('div')
    document.body.append(host)
    mountInputBar(
      host,
      store,
      createApi({
        currentBranch: 'main',
        promptState: { startingCommit: 'a'.repeat(40), dirty: true },
        onPrepareCheckout: async (_projectId, _threadId, _prompt, choice) => {
          choices.push(choice)
          order.push('prepare')
          return { checkoutMode: 'shared', choice: 'automatic', branch: 'main' }
        },
        onRun: async () => {
          order.push('run')
        },
      }),
    )
    await settle()

    const composer = host.querySelector<HTMLElement>('.prompt-input')
    const submit = host.querySelector<HTMLButtonElement>('.submit-btn')
    assert.ok(composer)
    assert.ok(submit)
    composer.textContent = 'Refactor the parser'
    submit.click()
    await flush()

    const sendAnyway = host.querySelector<HTMLButtonElement>('.composer-dirty-send-btn')
    assert.ok(sendAnyway)
    sendAnyway.click()
    await flush()

    assert.deepEqual(choices, ['automatic'])
    assert.deepEqual(order, ['prepare', 'run'])
    const warning = host.querySelector<HTMLElement>('.composer-dirty-warning')
    assert.ok(warning)
    assert.equal(warning.hidden, true)
    assert.equal(store.getState().threads[0]?.messages[0]?.content, 'Refactor the parser')
  })

  it('does not warn on a clean checkout', async () => {
    const order: string[] = []
    const store = createStore({
      workspaceRoot: '/repo',
      projects: [{ id: 'project-1', name: 'Project', path: '/repo' }],
      activeProjectId: 'project-1',
      activeThreadId: 'thread-1',
      threads: [thread()],
    })
    const host = document.createElement('div')
    document.body.append(host)
    mountInputBar(
      host,
      store,
      createApi({
        currentBranch: 'main',
        promptState: { startingCommit: 'a'.repeat(40), dirty: false },
        onRun: async () => {
          order.push('run')
        },
      }),
    )
    await settle()

    const composer = host.querySelector<HTMLElement>('.prompt-input')
    const submit = host.querySelector<HTMLButtonElement>('.submit-btn')
    assert.ok(composer)
    assert.ok(submit)
    composer.textContent = 'Refactor the parser'
    submit.click()
    await flush()

    assert.deepEqual(order, ['run'])
    const warning = host.querySelector<HTMLElement>('.composer-dirty-warning')
    assert.ok(warning)
    assert.equal(warning.hidden, true)
  })

  it('does not warn when the thread already picked an isolated worktree', async () => {
    const order: string[] = []
    const choices: string[] = []
    const store = createStore({
      workspaceRoot: '/repo',
      projects: [{ id: 'project-1', name: 'Project', path: '/repo' }],
      activeProjectId: 'project-1',
      activeThreadId: 'thread-1',
      threads: [thread()],
    })
    const host = document.createElement('div')
    document.body.append(host)
    mountInputBar(
      host,
      store,
      createApi({
        currentBranch: 'main',
        promptState: { startingCommit: 'a'.repeat(40), dirty: true },
        onPrepareCheckout: async (_projectId, _threadId, _prompt, choice) => {
          choices.push(choice)
          order.push('prepare')
          return {
            checkoutMode: 'worktree',
            choice: 'worktree',
            branch: 'copse/first-message',
            worktree: {
              path: '/worktrees/thread-1',
              branch: 'copse/first-message',
              baseBranch: 'main',
              baseCommit: 'a'.repeat(40),
              createdAt: 2,
              seededFromDirtyProject: false,
            },
          }
        },
        onRun: async () => {
          order.push('run')
        },
      }),
    )
    await settle()

    const choiceBtn = host.querySelector<HTMLButtonElement>('.footer-checkout-btn')
    const isolated = host.querySelector<HTMLButtonElement>('[data-checkout-choice="worktree"]')
    const composer = host.querySelector<HTMLElement>('.prompt-input')
    const submit = host.querySelector<HTMLButtonElement>('.submit-btn')
    assert.ok(choiceBtn)
    assert.ok(isolated)
    assert.ok(composer)
    assert.ok(submit)
    choiceBtn.click()
    isolated.click()
    composer.textContent = 'Refactor the parser'
    submit.click()
    await flush()

    assert.deepEqual(choices, ['worktree'])
    assert.deepEqual(order, ['prepare', 'run'])
    const warning = host.querySelector<HTMLElement>('.composer-dirty-warning')
    assert.ok(warning)
    assert.equal(warning.hidden, true)
  })

  it('does not warn on a second prompt in an already-started thread', async () => {
    const order: string[] = []
    const store = createStore({
      workspaceRoot: '/repo',
      projects: [{ id: 'project-1', name: 'Project', path: '/repo' }],
      activeProjectId: 'project-1',
      activeThreadId: 'thread-1',
      threads: [{ ...thread('main'), worktreeChoice: 'automatic' }],
    })
    addMessage(store, 'thread-1', 'user', 'first message')
    const host = document.createElement('div')
    document.body.append(host)
    mountInputBar(
      host,
      store,
      createApi({
        currentBranch: 'main',
        promptState: { startingCommit: 'a'.repeat(40), dirty: true },
        onRun: async () => {
          order.push('run')
        },
      }),
    )
    await settle()

    const composer = host.querySelector<HTMLElement>('.prompt-input')
    const submit = host.querySelector<HTMLButtonElement>('.submit-btn')
    assert.ok(composer)
    assert.ok(submit)
    composer.textContent = 'Follow-up prompt'
    submit.click()
    await flush()

    assert.deepEqual(order, ['run'])
    const warning = host.querySelector<HTMLElement>('.composer-dirty-warning')
    assert.ok(warning)
    assert.equal(warning.hidden, true)
  })
})

describe('input bar attachments across a thread switch', () => {
  /**
   * An attachment is bound to the thread that was active when it was attached:
   * `archive:attach` has already stored the file under that thread's
   * `blobs/media/`. Carrying the chip to another thread recorded a path into a
   * directory the receiving thread does not own — observed in the wild as a
   * thread whose `meta.archives` pointed into a different thread's blobs, which
   * dangles the moment the original thread is deleted. Draft chips stay with
   * the attaching thread and come back when the user returns.
   */
  it('does not carry attachment chips onto a different thread', async () => {
    const first = thread()
    const second: Thread = { ...thread(), id: 'thread-2', title: 'Second' }
    const store = createStore({
      workspaceRoot: '/repo',
      projects: [{ id: 'project-1', name: 'Project', path: '/repo' }],
      activeProjectId: 'project-1',
      activeThreadId: first.id,
      threads: [first, second],
    })
    const host = document.createElement('div')
    document.body.append(host)
    mountInputBar(host, store, createApi({ currentBranch: 'main' }))
    await settle()

    const handlers = getPromptAttachmentHandlers()
    assert.ok(handlers, 'composer registered its attachment handlers')
    await handlers.attachArchive({ name: 'bundle.zip', bytes: new ArrayBuffer(8) })
    await settle()
    assert.equal(
      host.querySelectorAll('.attachment-chips .archive-chip').length,
      1,
      'the archive chip is attached to the active thread',
    )

    store.setState({ activeThreadId: second.id })
    await settle()

    assert.equal(
      host.querySelectorAll('.attachment-chips .archive-chip').length,
      0,
      'switching threads clears the chip rather than re-homing it',
    )
  })

  it('restores draft attachment chips when returning to the attaching thread', async () => {
    const first = thread()
    const second: Thread = { ...thread(), id: 'thread-2', title: 'Second' }
    const store = createStore({
      workspaceRoot: '/repo',
      projects: [{ id: 'project-1', name: 'Project', path: '/repo' }],
      activeProjectId: 'project-1',
      activeThreadId: first.id,
      threads: [first, second],
    })
    const host = document.createElement('div')
    document.body.append(host)
    mountInputBar(host, store, createApi({ currentBranch: 'main' }))
    await settle()

    const handlers = getPromptAttachmentHandlers()
    assert.ok(handlers, 'composer registered its attachment handlers')
    handlers.attachImage('data:image/png;base64,abc', 'image/png')
    await handlers.attachArchive({ name: 'bundle.zip', bytes: new ArrayBuffer(8) })
    const composer = host.querySelector<HTMLElement>('.prompt-input')
    assert.ok(composer)
    composer.textContent = 'look at this'
    composer.dispatchEvent(new Event('input', { bubbles: true }))
    await settle()

    store.setState({ activeThreadId: second.id })
    await settle()
    assert.equal(host.querySelectorAll('.attachment-chips .image-chip').length, 0)
    assert.equal(host.querySelectorAll('.attachment-chips .archive-chip').length, 0)

    store.setState({ activeThreadId: first.id })
    await settle()

    assert.equal(
      host.querySelectorAll('.attachment-chips .image-chip').length,
      1,
      'the image chip returns with the draft',
    )
    assert.equal(
      host.querySelectorAll('.attachment-chips .archive-chip').length,
      1,
      'the archive chip returns with the draft',
    )
    assert.equal(composer.textContent, 'look at this')
  })

  it('returns archives and videos that finish storing after a switch to their original thread', async () => {
    const first = thread()
    const second: Thread = { ...thread(), id: 'thread-2', title: 'Second' }
    const store = createStore({
      workspaceRoot: '/repo',
      projects: [{ id: 'project-1', name: 'Project', path: '/repo' }],
      activeProjectId: 'project-1',
      activeThreadId: first.id,
      threads: [first, second],
    })
    const host = document.createElement('div')
    document.body.append(host)
    const api = createApi({ currentBranch: 'main' })
    let resolveArchive: ((ref: ArchiveAttachmentRef) => void) | undefined
    let resolveVideo: ((ref: Awaited<ReturnType<ApiClient['video']['attach']>>) => void) | undefined
    api.archive = {
      ...api.archive,
      attach: (): Promise<ArchiveAttachmentRef> =>
        new Promise<ArchiveAttachmentRef>((resolve) => {
          resolveArchive = resolve
        }),
    }
    api.video = {
      ...api.video,
      attach: (): Promise<Awaited<ReturnType<ApiClient['video']['attach']>>> =>
        new Promise<Awaited<ReturnType<ApiClient['video']['attach']>>>((resolve) => {
          resolveVideo = resolve
        }),
    }
    mountInputBar(host, store, api)
    await settle()

    const handlers = getPromptAttachmentHandlers()
    assert.ok(handlers)
    const archivePending = handlers.attachArchive({
      name: 'late.zip',
      bytes: new ArrayBuffer(8),
    })
    const videoPending = handlers.attachVideo({
      name: 'late.webm',
      mimeType: 'video/webm',
      bytes: new ArrayBuffer(8),
    })

    store.setState({ activeThreadId: second.id })
    await settle()
    assert.ok(resolveArchive)
    assert.ok(resolveVideo)
    resolveArchive({
      path: `/store/${first.id}/blobs/media/late.zip`,
      name: 'late.zip',
      sizeBytes: 8,
    })
    resolveVideo({
      path: `/store/${first.id}/blobs/media/late.webm`,
      name: 'late.webm',
      mimeType: 'video/webm',
      sizeBytes: 8,
    })
    await Promise.all([archivePending, videoPending])
    await settle()

    assert.equal(
      host.querySelectorAll('.attachment-chips .archive-chip, .attachment-chips .video-chip')
        .length,
      0,
      'late storage does not leak either chip into the newly active thread',
    )

    store.setState({ activeThreadId: first.id })
    await settle()

    assert.equal(host.querySelectorAll('.attachment-chips .archive-chip').length, 1)
    assert.equal(host.querySelectorAll('.attachment-chips .video-chip').length, 1)
  })

  it("sends a completed background command to its originating thread's agent", async () => {
    const first: Thread = {
      ...thread(),
      messages: [
        {
          id: 'assistant-1',
          role: 'assistant',
          content: '```sh\npnpm test\n```',
          toolCalls: [],
          createdAt: 1,
        },
      ],
    }
    const second: Thread = { ...thread(), id: 'thread-2', title: 'Second' }
    const store = createStore({
      workspaceRoot: '/repo',
      projects: [{ id: 'project-1', name: 'Project', path: '/repo' }],
      activeProjectId: 'project-1',
      activeThreadId: first.id,
      threads: [first, second],
    })
    const runs: Array<{ threadId: string; payload: string }> = []
    const host = document.createElement('div')
    document.body.append(host)
    mountInputBar(
      host,
      store,
      createApi({
        currentBranch: 'main',
        onRun: async (_projectId, threadId, payload) => {
          runs.push({ threadId, payload })
        },
      }),
    )
    await settle()

    store.setState({ activeThreadId: second.id })
    await settle()
    store.emit('code_block_run_finished', {
      id: 'run-1',
      projectId: 'project-1',
      threadId: first.id,
      exitCode: 0,
      output: 'PASS',
      shell: {
        tabId: 'terminal-1',
        label: 'Run · pnpm test · exit 0',
        content: 'Command:\npnpm test\n\nExit code: 0\n\nTerminal output:\nPASS',
      },
    })
    await flush()

    assert.equal(runs.length, 1, 'the result starts a turn without a Send')
    const run = runs[0]
    assert.ok(run)
    assert.equal(run.threadId, first.id, 'the originating thread, not the active one')
    assert.match(run.payload, /Shell: Run · pnpm test · exit 0/)
    assert.match(run.payload, /Terminal output:\\nPASS/)
    const sent = getThreadById(store, first.id)?.messages.at(-1)
    assert.equal(sent?.role, 'user')
    assert.equal(sent.content, '')
    assert.deepEqual(sent.attachments, [
      {
        kind: 'shell',
        label: 'Run · pnpm test · exit 0',
        content: 'Command:\npnpm test\n\nExit code: 0\n\nTerminal output:\nPASS',
      },
    ])
    assert.equal(getThreadById(store, second.id)?.messages.length, 0)

    store.setState({ activeThreadId: first.id })
    await settle()
    assert.equal(
      host.querySelectorAll('.attachment-chips .shell-chip').length,
      0,
      'a sent result is not also left on the draft',
    )
  })

  it("keeps a command's result on its thread's draft when the thread cannot take it", async () => {
    // The thread belongs to `feature` but the shared checkout is on `main`: the
    // composer refuses to send there, and so does an automatic send.
    const first = thread('feature')
    const second: Thread = { ...thread(), id: 'thread-2', title: 'Second' }
    const store = createStore({
      workspaceRoot: '/repo',
      projects: [{ id: 'project-1', name: 'Project', path: '/repo' }],
      activeProjectId: 'project-1',
      activeThreadId: first.id,
      threads: [first, second],
    })
    let runs = 0
    const host = document.createElement('div')
    document.body.append(host)
    mountInputBar(
      host,
      store,
      createApi({
        currentBranch: 'main',
        onRun: async () => {
          runs += 1
        },
      }),
    )
    await settle()

    store.setState({ activeThreadId: second.id })
    await settle()
    store.emit('code_block_run_finished', {
      id: 'run-1',
      projectId: 'project-1',
      threadId: first.id,
      exitCode: 0,
      output: 'PASS',
      shell: {
        tabId: 'terminal-1',
        label: 'Run · pnpm test · exit 0',
        content: 'Command:\npnpm test\n\nExit code: 0\n\nTerminal output:\nPASS',
      },
    })
    await flush()

    assert.equal(runs, 0)
    assert.equal(
      host.querySelectorAll('.attachment-chips .shell-chip').length,
      0,
      'the result does not leak into the newly active thread',
    )

    store.setState({ activeThreadId: first.id })
    await settle()

    const label = host.querySelector<HTMLElement>('.shell-chip .attachment-chip-label')
    assert.ok(label, 'the command result returns with its originating composer')
    assert.equal(label.textContent, 'Run · pnpm test · exit 0')
  })

  it('binds a stored archive to the thread that was active when it was attached', async () => {
    // The other half of the same bug: the path the composer holds names the
    // attaching thread's directory, which is why carrying it across a switch
    // cannot be made correct simply by re-recording it on the new thread.
    const store = createStore({
      workspaceRoot: '/repo',
      projects: [{ id: 'project-1', name: 'Project', path: '/repo' }],
      activeProjectId: 'project-1',
      activeThreadId: 'thread-1',
      threads: [thread()],
    })
    const host = document.createElement('div')
    document.body.append(host)
    mountInputBar(host, store, createApi({ currentBranch: 'main' }))
    await settle()

    const handlers = getPromptAttachmentHandlers()
    assert.ok(handlers)
    await handlers.attachArchive({ name: 'bundle.zip', bytes: new ArrayBuffer(8) })
    await settle()

    const chip = host.querySelector('.attachment-chips .archive-chip')
    assert.ok(chip)
    assert.match(chip.textContent, /bundle\.zip/)
  })
})

describe('input bar browse button', () => {
  it('opens the native file picker when the attach button is clicked', async () => {
    const store = createStore({
      workspaceRoot: '/repo',
      activeThreadId: 'thread-1',
      threads: [thread()],
    })
    const host = document.createElement('div')
    document.body.append(host)
    mountInputBar(host, store, createApi({ currentBranch: 'main' }))
    await settle()

    const attachBtn = host.querySelector<HTMLButtonElement>('.attach-btn')
    assert.ok(attachBtn, 'attach button is rendered')
    const fileInput = host.querySelector<HTMLInputElement>('.attach-file-input')
    assert.ok(fileInput)
    assert.equal(attachBtn.getAttribute('aria-label'), 'Attach files')
    assert.equal(fileInput.type, 'file')
    assert.equal(fileInput.multiple, true)

    let clicked = false
    fileInput.click = (): void => {
      clicked = true
    }
    attachBtn.click()
    assert.equal(clicked, true, 'clicking the attach button opens the file picker')
  })

  it('attaches a selected file as a chip', async () => {
    const store = createStore({
      workspaceRoot: null,
      projects: [{ id: 'project-1', name: 'Project', path: '/repo' }],
      activeProjectId: 'project-1',
      activeThreadId: 'thread-1',
      threads: [thread()],
    })
    const host = document.createElement('div')
    document.body.append(host)
    mountInputBar(host, store, createApi({ currentBranch: 'main' }))
    await settle()

    const fileInput = host.querySelector<HTMLInputElement>('.attach-file-input')
    assert.ok(fileInput)
    const file = new File(['hello world'], 'notes.txt', { type: 'text/plain' })
    Object.defineProperty(fileInput, 'files', { value: [file], configurable: true })
    fileInput.dispatchEvent(new Event('change'))
    await flush()

    const chip = host.querySelector<HTMLElement>('.attachment-chips .attachment-chip')
    assert.ok(chip, 'an attachment chip is rendered for the selected file')
    // The name renders inside the clipped label span, so a long filename
    // ellipsizes instead of overflowing the pill.
    const label = chip.querySelector<HTMLElement>('.attachment-chip-label')
    assert.ok(label, 'the chip renders its name in the clipped label span')
    assert.match(label.textContent, /notes\.txt/)

    const composer = host.querySelector<HTMLElement>('.prompt-input')
    const submit = host.querySelector<HTMLButtonElement>('.submit-btn')
    assert.ok(composer)
    assert.ok(submit)
    composer.textContent = 'Review this file'
    submit.click()
    await flush()

    assert.deepEqual(store.getState().threads[0]?.messages[0]?.attachments, [
      { kind: 'file', label: 'notes.txt', content: 'hello world' },
    ])
  })
})

describe('input bar thread mentions', () => {
  it('keeps the selected thread inline through a draft switch and send', async () => {
    const first = thread()
    const second: Thread = { ...thread(), id: 'thread-2', title: 'Second' }
    const store = createStore({
      workspaceRoot: '/repo',
      projects: [{ id: 'project-1', name: 'Project', path: '/repo' }],
      activeProjectId: 'project-1',
      activeThreadId: first.id,
      threads: [first, second],
    })
    const referencedThread: ThreadCatalogHit = {
      id: 'thread-auth',
      title: 'Auth refactor',
      createdAt: 1,
      updatedAt: 2,
      digest: 'Authentication cleanup',
      path: 'thread-auth',
      spinePath: '/chat/project-1/thread-auth/events.jsonl',
      prRefs: [],
    }
    const host = document.createElement('div')
    document.body.append(host)
    mountInputBar(
      host,
      store,
      createApi({ currentBranch: 'main', catalogThreads: [referencedThread] }),
    )
    await settle()

    const composer = host.querySelector<HTMLElement>('.prompt-input')
    assert.ok(composer)
    composer.textContent = 'From @auth please compare'
    composer.focus()
    const composerText = composer.firstChild
    const selection = document.getSelection()
    assert.ok(composerText)
    assert.ok(selection)
    const range = document.createRange()
    range.setStart(composerText, 'From @auth'.length)
    range.collapse(true)
    selection.removeAllRanges()
    selection.addRange(range)
    composer.dispatchEvent(new Event('input', { bubbles: true }))
    await flush()

    const item = host.querySelector<HTMLElement>('.mention-item-thread')
    assert.ok(item)
    item.dispatchEvent(new window.MouseEvent('mousedown', { bubbles: true, cancelable: true }))
    await settle()

    const chip = composer.querySelector<HTMLElement>('.inline-thread-chip')
    assert.ok(chip, 'the thread chip is inside the editable sentence')
    assert.equal(chip.dataset['threadId'], 'thread-auth')
    assert.ok(chip.querySelector('svg[data-icon="thread"]'))
    assert.equal(host.querySelector('.attachment-chips .thread-chip'), null)
    assert.doesNotMatch(composer.textContent, /@auth/)

    store.setState({ activeThreadId: second.id })
    await settle()
    assert.equal(composer.querySelector('.inline-thread-chip'), null)

    store.setState({ activeThreadId: first.id })
    await settle()
    assert.deepEqual(
      Array.from(composer.childNodes).map((node) =>
        node instanceof HTMLElement && node.classList.contains('inline-thread-chip')
          ? '[thread]'
          : node.textContent,
      ),
      ['From ', '[thread]', ' please compare'],
      'the thread chip returns to its original sentence position',
    )

    const submit = host.querySelector<HTMLButtonElement>('.submit-btn')
    assert.ok(submit)
    submit.click()
    await flush()

    const message = getThreadById(store, first.id)?.messages[0]
    assert.ok(message)
    assert.equal(message.content, `From ${CHIP_CHAR} please compare`)
    assert.deepEqual(message.attachments, [
      { kind: 'thread', label: 'Auth refactor', placement: 'inline' },
    ])
  })
})

/** Index into a NodeList-derived array with a failure message instead of `!`. */
function nth<T>(items: readonly T[], index: number): T {
  const value = items[index]
  assert.ok(value, `expected an element at index ${String(index)}`)
  return value
}

describe('input bar attachment previews', () => {
  before(patchPreviewDialog)

  /**
   * A chip is the only thing standing between "I attached something" and a sent
   * prompt, so its snapshot has to be inspectable before send — not only after,
   * from the transcript. The affordance rides the label because the pill itself
   * already holds the ✕ button.
   */
  it('opens an attached file in the preview modal from the composer', async () => {
    const store = createStore({
      workspaceRoot: null,
      projects: [{ id: 'project-1', name: 'Project', path: '/repo' }],
      activeProjectId: 'project-1',
      activeThreadId: 'thread-1',
      threads: [thread()],
    })
    const host = document.createElement('div')
    document.body.append(host)
    mountInputBar(host, store, createApi({ currentBranch: 'main' }))
    await settle()

    const handlers = getPromptAttachmentHandlers()
    assert.ok(handlers, 'composer registered its attachment handlers')
    handlers.attachFile({ path: '/repo/src/notes.txt', content: 'release checklist' })
    await flush()

    const label = host.querySelector<HTMLElement>('.attachment-chip .attachment-chip-label')
    assert.ok(label, 'the file chip renders its label')
    assert.equal(label.getAttribute('role'), 'button')
    assert.equal(label.getAttribute('aria-label'), 'Preview notes.txt')
    label.dispatchEvent(new window.MouseEvent('click', { bubbles: true, cancelable: true }))

    const dialog = document.querySelector<HTMLDialogElement>('.attachment-preview-dialog')
    assert.ok(dialog)
    assert.equal(dialog.open, true)
    assert.equal(dialog.querySelector('.attachment-preview-title')?.textContent, 'notes.txt')
    assert.equal(dialog.querySelector('.attachment-preview-text')?.textContent, 'release checklist')
    dialog.close()
  })

  it('opens an attached terminal selection in the preview modal', async () => {
    const store = createStore({
      workspaceRoot: null,
      projects: [{ id: 'project-1', name: 'Project', path: '/repo' }],
      activeProjectId: 'project-1',
      activeThreadId: 'thread-1',
      threads: [thread()],
    })
    const host = document.createElement('div')
    document.body.append(host)
    mountInputBar(host, store, createApi({ currentBranch: 'main' }))
    await settle()

    const unregister = registerShellCatalog(
      () => [
        {
          tabId: 'tab-1',
          sessionId: 'sess-1',
          label: 'npm test',
          scopeId: 'thread-1',
          active: true,
        },
      ],
      () => 'PASS\n2 tests',
    )
    try {
      const composer = host.querySelector<HTMLElement>('.prompt-input')
      assert.ok(composer)
      composer.textContent = '@shell'
      composer.dispatchEvent(new Event('input', { bubbles: true }))
      await flush()

      const shellRow = host.querySelector<HTMLElement>('.mention-item-shell')
      assert.ok(shellRow, 'the @shell mention lists the open tab')
      shellRow.dispatchEvent(new Event('mousedown', { bubbles: true }))
      await flush()

      const label = host.querySelector<HTMLElement>('.shell-chip .attachment-chip-label')
      assert.ok(label, 'the shell chip renders its label')
      assert.equal(label.getAttribute('aria-label'), 'Preview npm test')
      label.dispatchEvent(new window.MouseEvent('click', { bubbles: true, cancelable: true }))

      const dialog = document.querySelector<HTMLDialogElement>('.attachment-preview-dialog')
      assert.ok(dialog)
      assert.equal(dialog.open, true)
      assert.equal(dialog.querySelector('.attachment-preview-text')?.textContent, 'PASS\n2 tests')
      dialog.close()
    } finally {
      unregister()
    }
  })

  const PNG =
    'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg=='

  /**
   * New-thread view is an empty composer — there is no transcript yet — so the
   * only place to inspect an attached image is the chip itself. It must open the
   * same shared lightbox as a sent message thumb.
   */
  it('opens an attached image in the preview modal from the composer', async () => {
    const store = createStore({
      workspaceRoot: null,
      projects: [{ id: 'project-1', name: 'Project', path: '/repo' }],
      activeProjectId: 'project-1',
      activeThreadId: 'thread-1',
      threads: [thread()],
    })
    const host = document.createElement('div')
    document.body.append(host)
    mountInputBar(host, store, createApi({ currentBranch: 'main' }))
    await settle()

    const handlers = getPromptAttachmentHandlers()
    assert.ok(handlers, 'composer registered its attachment handlers')
    handlers.attachImage(PNG, 'image/png')
    await flush()

    const thumb = host.querySelector<HTMLImageElement>('.image-chip img.image-expandable')
    assert.ok(thumb, 'the image chip renders an expandable thumbnail')
    assert.equal(thumb.getAttribute('role'), 'button')
    assert.equal(thumb.getAttribute('aria-label'), 'Expand Attached image')
    thumb.dispatchEvent(new window.MouseEvent('click', { bubbles: true, cancelable: true }))

    const dialog = document.querySelector<HTMLDialogElement>('.attachment-preview-dialog')
    assert.ok(dialog)
    assert.equal(dialog.open, true)
    assert.equal(dialog.dataset['previewKind'], 'image')
    const expanded = dialog.querySelector<HTMLImageElement>('.image-expand-image')
    assert.ok(expanded)
    assert.equal(expanded.src, PNG)
    dialog.querySelector<HTMLButtonElement>('.image-expand-annotate')?.click()
    assert.equal(dialog.querySelector('.annotation-send')?.textContent, 'Update')
    assert.equal(host.querySelectorAll('.image-chip').length, 1)
    dialog.close()
  })

  it('opens an attached video in the preview modal from the composer', async () => {
    const store = createStore({
      workspaceRoot: null,
      projects: [{ id: 'project-1', name: 'Project', path: '/repo' }],
      activeProjectId: 'project-1',
      activeThreadId: 'thread-1',
      threads: [thread()],
    })
    const host = document.createElement('div')
    document.body.append(host)
    const api = createApi({ currentBranch: 'main' })
    const videoBytes = new Uint8Array([0, 0, 0, 1, 0x66, 0x74, 0x79, 0x70])
    api.video = {
      ...api.video,
      attach: async (): ReturnType<ApiClient['video']['attach']> => ({
        path: '/store/thread-1/blobs/media/clip.webm',
        name: 'clip.webm',
        mimeType: 'video/webm',
        sizeBytes: videoBytes.byteLength,
      }),
      read: async (): ReturnType<ApiClient['video']['read']> => ({
        bytes: videoBytes,
        mimeType: 'video/webm',
      }),
    }
    mountInputBar(host, store, api)
    await settle()

    const handlers = getPromptAttachmentHandlers()
    assert.ok(handlers, 'composer registered its attachment handlers')
    await handlers.attachVideo({
      name: 'clip.webm',
      mimeType: 'video/webm',
      bytes: videoBytes.buffer.slice(
        videoBytes.byteOffset,
        videoBytes.byteOffset + videoBytes.byteLength,
      ),
    })
    await flush()

    const label = host.querySelector<HTMLElement>('.video-chip .attachment-chip-label')
    assert.ok(label, 'the video chip renders its label')
    assert.equal(label.getAttribute('role'), 'button')
    assert.equal(label.getAttribute('aria-label'), 'Play clip.webm')
    label.dispatchEvent(new window.MouseEvent('click', { bubbles: true, cancelable: true }))
    await flush()

    const dialog = document.querySelector<HTMLDialogElement>('.attachment-preview-dialog')
    assert.ok(dialog)
    assert.equal(dialog.open, true)
    assert.equal(dialog.dataset['previewKind'], 'video')
    assert.ok(dialog.querySelector('video.video-expand-video'))
    dialog.close()
  })
})

describe('input bar image compatibility', () => {
  function imageModelApi(onRun?: () => Promise<void>): ApiClient {
    return createApi({
      currentBranch: 'main',
      ...(onRun ? { onRun } : {}),
      availableProviders: async () => ({ openrouter: true }),
      openRouterModels: async () => [
        {
          id: 'deepseek/deepseek-v4-flash',
          name: 'DeepSeek V4 Flash',
          inputPricePerMTok: 0,
          outputPricePerMTok: 0,
          supportsImages: false,
        },
        {
          id: 'anthropic/claude-sonnet',
          name: 'Claude Sonnet',
          inputPricePerMTok: 3,
          outputPricePerMTok: 15,
          supportsImages: true,
        },
      ],
      lmStudioModelInfo: async () => [
        { id: 'qwen/qwen3-vl', supportsImages: true },
        { id: 'qwen/qwen3-text', supportsImages: false },
      ],
    })
  }

  function imageModelStore(): ReturnType<typeof createStore> {
    return createStore({
      workspaceRoot: '/repo',
      projects: [{ id: 'project-1', name: 'Project', path: '/repo' }],
      activeProjectId: 'project-1',
      activeThreadId: 'thread-1',
      threads: [{ ...thread(), model: 'openrouter:deepseek/deepseek-v4-flash' }],
    })
  }

  it('warns before send and keeps the image prompt intact while suggesting a supporting model', async () => {
    let runs = 0
    const store = imageModelStore()
    const host = document.createElement('div')
    document.body.append(host)
    mountInputBar(
      host,
      store,
      imageModelApi(async () => {
        runs++
      }),
    )
    await settle()
    const composer = host.querySelector<HTMLElement>('.prompt-input')
    assert.ok(composer)
    composer.textContent = 'Describe this screenshot'
    composer.dispatchEvent(new Event('input', { bubbles: true }))
    getPromptAttachmentHandlers()?.attachImage('data:image/png;base64,abc', 'image/png')
    await flush()

    const warning = host.querySelector<HTMLElement>('.composer-image-warning')
    assert.ok(warning)
    assert.equal(warning.hidden, false)
    assert.match(warning.textContent, /DeepSeek V4 Flash can’t read image input/)
    assert.match(warning.textContent, /Use Claude Sonnet/)
    assert.match(warning.textContent, /Describe locally with qwen\/qwen3-vl/)

    host.querySelector<HTMLButtonElement>('.submit-btn')?.click()
    await flush()
    assert.equal(runs, 0, 'known-incompatible image prompt must not reach the provider')
    assert.equal(composer.textContent, 'Describe this screenshot')
    assert.equal(host.querySelectorAll('.image-chip').length, 1)

    host.querySelector<HTMLButtonElement>('.composer-image-model-btn')?.click()
    await flush()
    assert.equal(
      store.getState().threads[0]?.model,
      'openrouter:anthropic/claude-sonnet',
      'suggestion switches the thread but leaves sending to the user',
    )
    assert.equal(composer.textContent, 'Describe this screenshot')
    assert.equal(host.querySelectorAll('.image-chip').length, 1)
    assert.equal(warning.hidden, true)
  })

  it('uses undecorated catalog names in image actions and attribution while preserving custom punctuation', async () => {
    for (const model of [
      { id: 'anthropic/claude-sonnet-4-6', name: 'Claude Sonnet 4.6', annotated: true },
      { id: 'custom/vision', name: 'Research: model — draft', annotated: false },
    ]) {
      document.body.innerHTML = ''
      const host = document.createElement('div')
      document.body.append(host)
      const api = imageModelApi()
      api.openRouter.models = async (): ReturnType<ApiClient['openRouter']['models']> => [
        {
          id: 'deepseek/deepseek-v4-flash',
          name: 'DeepSeek V4 Flash',
          inputPricePerMTok: 0,
          outputPricePerMTok: 0,
          supportsImages: false,
        },
        {
          id: model.id,
          name: model.name,
          inputPricePerMTok: 3,
          outputPricePerMTok: 15,
          supportsImages: true,
        },
      ]
      api.lmStudio.modelInfo = async (): ReturnType<ApiClient['lmStudio']['modelInfo']> => []
      let usedModel = ''
      api.agent.describeImages = async (
        _projectId,
        _threadId,
        value,
      ): Promise<{ text: string }> => {
        usedModel = value
        return { text: 'A visible diagram.' }
      }
      mountInputBar(host, imageModelStore(), api)
      await settle()
      getPromptAttachmentHandlers()?.attachImage('data:image/png;base64,abc', 'image/png')
      await flush()
      assert.equal(
        host.querySelector('.composer-image-model-btn')?.textContent,
        `Use ${model.name}`,
      )
      assert.equal(
        host.querySelector('.composer-image-describe-btn')?.textContent,
        `Describe with ${model.name}`,
      )
      if (model.annotated) {
        host
          .querySelector<HTMLButtonElement>(
            '.composer-image-description-picker .model-picker-trigger',
          )
          ?.click()
        await flush()
        assert.match(
          host.querySelector('.composer-image-description-picker .model-picker-option')
            ?.textContent ?? '',
          /Claude Sonnet 4\.6: intellect .*\$/,
          'the picker retains the annotated catalog label',
        )
      }
      host.querySelector<HTMLButtonElement>('.composer-image-describe-btn')?.click()
      await flush()
      assert.equal(usedModel, `openrouter:${model.id}`)
      assert.equal(
        host.querySelector('.prompt-input')?.textContent,
        `[Image description generated by ${model.name}]\nA visible diagram.\n[End image description]`,
      )
    }
  })

  it('chooses image fidelity per chip and sends it on that image only', async () => {
    const store = createStore({
      workspaceRoot: '/repo',
      projects: [{ id: 'project-1', name: 'Project', path: '/repo' }],
      activeProjectId: 'project-1',
      activeThreadId: 'thread-1',
      // Image-capable, so the compatibility warning does not intercept the send.
      threads: [{ ...thread(), model: 'openrouter:anthropic/claude-sonnet' }],
    })
    const host = document.createElement('div')
    document.body.append(host)
    // The chosen fidelity rides on the agent run payload, not on the stored
    // message: the transcript keeps images as bare data URLs.
    let dispatched = ''
    const api = imageModelApi()
    api.agent.run = async (_projectId, _threadId, prompt): Promise<void> => {
      dispatched = prompt
    }
    mountInputBar(host, store, api)
    await settle()
    const composer = host.querySelector<HTMLElement>('.prompt-input')
    assert.ok(composer)
    composer.textContent = 'what broke?'
    composer.dispatchEvent(new Event('input', { bubbles: true }))
    const handlers = getPromptAttachmentHandlers()
    handlers?.attachImage('data:image/png;base64,trace', 'image/png')
    handlers?.attachImage('data:image/png;base64,frame', 'image/png')
    await flush()

    const chips = [...host.querySelectorAll<HTMLElement>('.image-chip')]
    assert.equal(chips.length, 2)
    // Untouched attachments stay at auto and carry no badge.
    assert.deepEqual(
      chips.map((c) => c.dataset['detail']),
      ['auto', 'auto'],
    )

    nth(chips, 0).dispatchEvent(
      new window.MouseEvent('contextmenu', { bubbles: true, cancelable: true }),
    )
    const items = [...document.querySelectorAll<HTMLButtonElement>('.context-menu-item')]
    assert.deepEqual(
      items.map((b) => b.textContent.trim()),
      [
        '✓ Auto detail (provider decides)',
        'Low detail — cheapest, text may be unreadable',
        'High detail — full fidelity, most tokens',
      ],
    )
    nth(items, 2).click()
    await flush()

    assert.equal(nth(chips, 0).dataset['detail'], 'high')
    assert.equal(nth(chips, 1).dataset['detail'], 'auto', 'the other image is untouched')

    composer.dispatchEvent(
      new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }),
    )
    await flush()
    await flush()

    const parsed: unknown = JSON.parse(dispatched)
    const content =
      parsed !== null && typeof parsed === 'object' && 'content' in parsed ? parsed.content : null
    assert.ok(Array.isArray(content))
    assert.deepEqual(
      content.filter(
        (part: unknown) =>
          part !== null && typeof part === 'object' && 'type' in part && part.type === 'image',
      ),
      [
        { type: 'image', dataUrl: 'data:image/png;base64,trace', detail: 'high' },
        // `auto` is omitted rather than sent, so an untouched image is byte-for-byte
        // the content Copse has always dispatched.
        { type: 'image', dataUrl: 'data:image/png;base64,frame' },
      ],
    )
  })

  it('can continue immediately by sending the prompt without its image', async () => {
    let runs = 0
    const store = imageModelStore()
    const host = document.createElement('div')
    document.body.append(host)
    mountInputBar(
      host,
      store,
      imageModelApi(async () => {
        runs++
      }),
    )
    await settle()
    const composer = host.querySelector<HTMLElement>('.prompt-input')
    assert.ok(composer)
    composer.textContent = 'Continue from my text'
    composer.dispatchEvent(new Event('input', { bubbles: true }))
    getPromptAttachmentHandlers()?.attachImage('data:image/png;base64,abc', 'image/png')
    await flush()

    host.querySelector<HTMLButtonElement>('.composer-image-without-btn')?.click()
    await flush()
    assert.equal(runs, 1)
    const sent = store.getState().threads[0]?.messages.at(-1)
    assert.ok(sent)
    assert.equal(sent.content, 'Continue from my text')
    assert.equal(sent.images, undefined)
  })

  it('describes locally into an attributed editable draft without sending', async () => {
    let runs = 0
    let descriptorModel = ''
    let descriptorPrompt = ''
    const store = imageModelStore()
    const host = document.createElement('div')
    document.body.append(host)
    const api = imageModelApi(async () => {
      runs++
    })
    api.agent.describeImages = async (
      _projectId,
      _threadId,
      model,
      prompt,
      images,
    ): Promise<{ text: string }> => {
      descriptorModel = model
      descriptorPrompt = prompt
      assert.deepEqual(images, ['data:image/png;base64,abc'])
      return { text: 'A dark settings panel with a Sources section.' }
    }
    mountInputBar(host, store, api)
    await settle()
    const composer = host.querySelector<HTMLElement>('.prompt-input')
    assert.ok(composer)
    composer.textContent = 'Check the colour section'
    composer.dispatchEvent(new Event('input', { bubbles: true }))
    getPromptAttachmentHandlers()?.attachImage('data:image/png;base64,abc', 'image/png')
    await flush()

    host.querySelector<HTMLButtonElement>('.composer-image-describe-btn')?.click()
    await flush()

    assert.equal(descriptorModel, 'lmstudio:qwen/qwen3-vl')
    assert.equal(descriptorPrompt, 'Check the colour section')
    assert.equal(runs, 0, 'description must wait for explicit Send')
    assert.equal(store.getState().threads[0]?.messages.length, 0)
    assert.match(composer.textContent, /Image description generated by qwen\/qwen3-vl/)
    assert.match(composer.textContent, /A dark settings panel with a Sources section\./)
    assert.equal(composer.getAttribute('contenteditable'), 'plaintext-only')
    assert.equal(document.activeElement, composer)
    host.querySelector<HTMLButtonElement>('.submit-btn')?.click()
    await flush()
    assert.equal(runs, 1)
    assert.equal(
      store.getState().threads[0]?.model,
      'openrouter:deepseek/deepseek-v4-flash',
      'the final turn stays on the originally selected text-only model',
    )
    const sent = store.getState().threads[0]?.messages.at(-1)
    assert.ok(sent)
    assert.equal(sent.images, undefined)
    assert.match(sent.content, /^Check the colour section/)
    assert.match(sent.content, /\[Image description generated by qwen\/qwen3-vl\]/)
    assert.match(sent.content, /A dark settings panel with a Sources section\./)
    assert.equal(host.querySelectorAll('.image-chip').length, 0)
  })

  it('offers only known image models and uses the chosen model without changing the chat model', async () => {
    const store = imageModelStore()
    const host = document.createElement('div')
    document.body.append(host)
    const api = imageModelApi()
    let usedModel = ''
    api.agent.describeImages = async (_projectId, _threadId, model): Promise<{ text: string }> => {
      usedModel = model
      return { text: 'A visible diagram.' }
    }
    mountInputBar(host, store, api)
    await settle()
    getPromptAttachmentHandlers()?.attachImage('data:image/png;base64,abc', 'image/png')
    await flush()
    const trigger = host.querySelector<HTMLButtonElement>(
      '.composer-image-description-picker .model-picker-trigger',
    )
    assert.ok(trigger, 'the description action has its own model chooser')
    trigger.click()
    await flush()
    const options = [
      ...host.querySelectorAll<HTMLButtonElement>(
        '.composer-image-description-picker .model-picker-option',
      ),
    ]
    assert.deepEqual(options.map((option) => option.dataset['value']).sort(), [
      'lmstudio:qwen/qwen3-vl',
      'openrouter:anthropic/claude-sonnet',
    ])
    options
      .find((option) => option.dataset['value'] === 'openrouter:anthropic/claude-sonnet')
      ?.click()
    await flush()
    assert.match(
      host.querySelector('.composer-image-describe-btn')?.textContent ?? '',
      /Claude Sonnet/,
    )
    // Ordinary compatibility refreshes must preserve the explicit choice.
    getPromptAttachmentHandlers()?.attachImage('data:image/png;base64,def', 'image/png')
    await flush()
    host.querySelector<HTMLButtonElement>('.composer-image-describe-btn')?.click()
    await flush()
    assert.equal(usedModel, 'openrouter:anthropic/claude-sonnet')
    assert.equal(store.getState().threads[0]?.model, 'openrouter:deepseek/deepseek-v4-flash')
    assert.equal(store.getState().threads[0]?.messages.length, 0)
    assert.match(
      host.querySelector('.prompt-input')?.textContent ?? '',
      /Image description generated by Claude Sonnet/,
    )
  })

  it('drops a delayed description after switching away and back while keeping the draft editable', async () => {
    const store = imageModelStore()
    const first = store.getState().threads[0]
    assert.ok(first)
    store.setState({ threads: [first, { ...thread(), id: 'thread-2', title: 'Other draft' }] })
    const host = document.createElement('div')
    document.body.append(host)
    const api = imageModelApi()
    let resolveDescription: ((value: { text: string }) => void) | undefined
    const description = new Promise<{ text: string }>((resolve) => {
      resolveDescription = resolve
    })
    api.agent.describeImages = (): Promise<{ text: string }> => description
    mountInputBar(host, store, api)
    await settle()
    const composer = host.querySelector<HTMLElement>('.prompt-input')
    assert.ok(composer)
    composer.textContent = 'Original draft'
    composer.dispatchEvent(new Event('input', { bubbles: true }))
    getPromptAttachmentHandlers()?.attachImage('data:image/png;base64,abc', 'image/png')
    await flush()
    host.querySelector<HTMLButtonElement>('.composer-image-describe-btn')?.click()
    assert.equal(composer.getAttribute('contenteditable'), 'false')
    const controls = host.querySelector<HTMLFieldSetElement>('.composer-image-description-actions')
    assert.equal(controls?.disabled, true)
    store.setState({ activeThreadId: 'thread-2' })
    await flush()
    assert.equal(composer.getAttribute('contenteditable'), 'plaintext-only')
    store.setState({ activeThreadId: 'thread-1' })
    await flush()
    assert.ok(resolveDescription)
    resolveDescription({ text: 'Late description from a previous view.' })
    await flush()
    assert.equal(composer.textContent, 'Original draft')
    assert.equal(host.querySelectorAll('.image-chip').length, 1)
    assert.equal(store.getState().threads[0]?.messages.length, 0)
    assert.equal(composer.getAttribute('contenteditable'), 'plaintext-only')
  })

  it('retains an image attached while an earlier description is pending', async () => {
    const store = imageModelStore()
    const host = document.createElement('div')
    document.body.append(host)
    const api = imageModelApi()
    let resolveDescription: ((value: { text: string }) => void) | undefined
    const description = new Promise<{ text: string }>((resolve) => {
      resolveDescription = resolve
    })
    api.agent.describeImages = (
      _project,
      _thread,
      _model,
      _prompt,
      images,
    ): Promise<{ text: string }> => {
      assert.deepEqual(images, ['data:image/png;base64,first'])
      return description
    }
    mountInputBar(host, store, api)
    await settle()
    getPromptAttachmentHandlers()?.attachImage('data:image/png;base64,first', 'image/png')
    await flush()
    host.querySelector<HTMLButtonElement>('.composer-image-describe-btn')?.click()
    getPromptAttachmentHandlers()?.attachImage('data:image/png;base64,later', 'image/png')
    assert.ok(resolveDescription)
    resolveDescription({ text: 'The first image.' })
    await flush()
    const images = [...host.querySelectorAll<HTMLImageElement>('.image-chip img')]
    assert.deepEqual(
      images.map((image) => image.src),
      ['data:image/png;base64,later'],
    )
    assert.match(host.querySelector('.prompt-input')?.textContent ?? '', /The first image\./)
    assert.equal(store.getState().threads[0]?.messages.length, 0)
    assert.equal(host.querySelector<HTMLElement>('.composer-image-warning')?.hidden, false)
  })
})

describe('input bar two-step stop', () => {
  it('arms on Escape and aborts on Enter without submitting the composer', async () => {
    let aborts = 0
    let runs = 0
    const runningThread = { ...thread(), status: 'running' as const }
    const store = createStore({
      workspaceRoot: '/repo',
      activeThreadId: runningThread.id,
      threads: [runningThread],
    })
    const host = document.createElement('div')
    document.body.append(host)
    const inputBar = mountInputBar(
      host,
      store,
      createApi({
        currentBranch: 'main',
        onAbort: async () => {
          aborts += 1
        },
        onRun: async () => {
          runs += 1
        },
      }),
    )
    await settle()

    const stopBtn = host.querySelector<HTMLButtonElement>('.stop-btn')
    const composer = host.querySelector<HTMLElement>('.prompt-input')
    assert.ok(stopBtn)
    assert.ok(composer)

    assert.equal(inputBar.handleStopShortcut('Escape'), true)
    assert.equal(stopBtn.classList.contains('stop-pending'), true)
    assert.equal(aborts, 0)

    composer.dispatchEvent(
      new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }),
    )
    await settle()

    assert.equal(aborts, 1)
    assert.equal(runs, 0)
    assert.equal(stopBtn.classList.contains('stop-pending'), false)
  })
})

describe('input bar two-step stop guards', () => {
  async function mountRunning(): Promise<{
    host: HTMLElement
    stopBtn: HTMLButtonElement
    inputBar: ReturnType<typeof mountInputBar>
    aborts: () => number
  }> {
    let aborts = 0
    const runningThread = { ...thread(), status: 'running' as const }
    const store = createStore({
      workspaceRoot: '/repo',
      activeThreadId: runningThread.id,
      threads: [runningThread],
    })
    const host = document.createElement('div')
    document.body.append(host)
    const inputBar = mountInputBar(
      host,
      store,
      createApi({
        currentBranch: 'main',
        onAbort: async () => {
          aborts += 1
        },
      }),
    )
    await settle()
    const stopBtn = host.querySelector<HTMLButtonElement>('.stop-btn')
    assert.ok(stopBtn)
    return { host, stopBtn, inputBar, aborts: () => aborts }
  }

  it('ignores Escape and Enter typed into another editor, such as the terminal', async () => {
    const { stopBtn, inputBar, aborts } = await mountRunning()
    const terminalInput = document.createElement('textarea')
    document.body.append(terminalInput)

    // vim's `Esc :wq Enter` in the terminal.
    assert.equal(inputBar.handleStopShortcut('Escape', terminalInput), false)
    assert.equal(stopBtn.classList.contains('stop-pending'), false)
    assert.equal(inputBar.handleStopShortcut('Enter', terminalInput), false)
    assert.equal(aborts(), 0)
    inputBar.unmount()
    terminalInput.remove()
  })

  it('disarms when another key is typed between Escape and Enter', async () => {
    const { stopBtn, inputBar, aborts } = await mountRunning()

    assert.equal(inputBar.handleStopShortcut('Escape', document.body), true)
    assert.equal(stopBtn.classList.contains('stop-pending'), true)
    document.body.dispatchEvent(new window.KeyboardEvent('keydown', { key: ':', bubbles: true }))
    assert.equal(stopBtn.classList.contains('stop-pending'), false)
    assert.equal(inputBar.handleStopShortcut('Enter', document.body), false)
    assert.equal(aborts(), 0)
    inputBar.unmount()
  })

  it('lets an armed stop lapse instead of waiting for Enter forever', async (t) => {
    const { stopBtn, inputBar, aborts } = await mountRunning()
    t.mock.timers.enable({ apis: ['setTimeout'] })

    assert.equal(inputBar.handleStopShortcut('Escape', document.body), true)
    t.mock.timers.tick(3_000)
    assert.equal(stopBtn.classList.contains('stop-pending'), false)
    assert.equal(inputBar.handleStopShortcut('Enter', document.body), false)
    assert.equal(aborts(), 0)
    t.mock.timers.reset()
    inputBar.unmount()
  })
})

describe('input bar document image paste', () => {
  // Counts reads of the pasted image: the composer reads it only when it takes
  // the paste. (The read itself yields no file — happy-dom has no FileReader.)
  function imagePaste(reads: { count: number }): Event {
    const event = new Event('paste', { bubbles: true, cancelable: true })
    Object.defineProperty(event, 'clipboardData', {
      value: {
        items: [
          {
            type: 'image/png',
            getAsFile: (): null => {
              reads.count += 1
              return null
            },
          },
        ],
        getData: () => '',
      },
    })
    return event
  }

  it('takes an image pasted onto the transcript but not one pasted into another editor', async () => {
    const store = createStore({
      workspaceRoot: '/repo',
      activeThreadId: 'thread-1',
      threads: [thread()],
    })
    const host = document.createElement('div')
    document.body.append(host)
    const inputBar = mountInputBar(host, store, createApi({ currentBranch: 'main' }))
    await settle()

    // A settings field, Monaco, or the terminal's helper textarea.
    const otherEditor = document.createElement('textarea')
    document.body.append(otherEditor)
    const foreignReads = { count: 0 }
    const foreign = imagePaste(foreignReads)
    otherEditor.dispatchEvent(foreign)
    assert.equal(foreign.defaultPrevented, false)
    assert.equal(foreignReads.count, 0)

    const transcriptReads = { count: 0 }
    const transcript = imagePaste(transcriptReads)
    document.body.dispatchEvent(transcript)
    assert.equal(transcript.defaultPrevented, true)
    // Earlier specs leave their input bars mounted, so count any read.
    assert.ok(transcriptReads.count > 0)

    inputBar.unmount()
    otherEditor.remove()
  })
})

describe('input bar skill invocation', () => {
  it('invokes /checkup even when the skills cache was primed empty', async () => {
    let runs = 0
    let listCalls = 0
    const checkup = {
      name: 'checkup',
      description: 'Run a Copse setup health check',
      source: 'bundled' as const,
      skillPath: '/app/assets/skills/checkup/SKILL.md',
      externalLinks: [] as string[],
    }
    const store = createStore({
      workspaceRoot: '/repo',
      projects: [{ id: 'project-1', name: 'Project', path: '/repo' }],
      activeProjectId: 'project-1',
      activeThreadId: 'thread-1',
      // Non-blank thread so submit skips checkout preparation.
      threads: [
        {
          ...thread(),
          messages: [{ id: 'm1', role: 'user', content: 'hi', toolCalls: [], createdAt: 1 }],
        },
      ],
    })
    const host = document.createElement('div')
    document.body.append(host)
    mountInputBar(
      host,
      store,
      createApi({
        currentBranch: 'main',
        listSkills: async () => {
          listCalls += 1
          // First call primes the mount-time cache as empty (registry still
          // scanning). Later calls — picker open / submit — see checkup.
          return listCalls === 1 ? [] : [checkup]
        },
        onRun: async () => {
          runs += 1
        },
      }),
    )
    await flush()

    const composer = host.querySelector<HTMLElement>('.prompt-input')
    const submitBtn = host.querySelector<HTMLButtonElement>('.submit-btn')
    assert.ok(composer)
    assert.ok(submitBtn)

    // Open the slash picker the way a user would: type `/checkup`.
    composer.textContent = '/checkup'
    composer.dispatchEvent(new Event('input', { bubbles: true }))
    await flush()

    const picker = host.querySelector<HTMLElement>('.skill-picker')
    assert.ok(picker)
    assert.equal(picker.hidden, false)
    assert.equal(picker.querySelector('.skill-item-name')?.textContent, '/checkup')

    submitBtn.click()
    await flush()

    assert.equal(
      document.querySelector('.toast-error')?.textContent ?? '',
      '',
      'must not toast Unknown skill when checkup is registered',
    )
    assert.equal(runs, 1)
  })
})

describe('input bar footer overflow menu', () => {
  // The demo suite pins these labels and their order, but `build` (which runs it)
  // is skipped on draft PRs — so the Guarded YOLO item was added to this menu and
  // the stale count assertion only surfaced when #1251 left draft. Assert it here
  // too, where it runs in the ordinary unit suite.
  it('puts the Guarded YOLO action first among the thread actions', async () => {
    const store = createStore({
      workspaceRoot: '/repo',
      projects: [{ id: 'project-1', name: 'Project', path: '/repo' }],
      activeProjectId: 'project-1',
      activeThreadId: 'thread-1',
      threads: [thread()],
    })
    const host = document.createElement('div')
    document.body.append(host)
    mountInputBar(host, store, createApi({ currentBranch: 'main', containerRunsEnabled: true }))
    await flush()

    const trigger = host.querySelector<HTMLButtonElement>('.footer-overflow-trigger')
    assert.ok(trigger)
    trigger.click()
    await settle()

    const labels = [...host.querySelectorAll('.footer-overflow-item')].map(
      (item) => item.textContent,
    )
    // Developer diagnostics are disabled for this fixture, so only the ordinary
    // thread actions remain visible, Guarded YOLO leading.
    assert.deepEqual(labels, ['Enable Guarded YOLO', 'Run unattended in a container…'])
  })
})

describe('input bar footer usage hover', () => {
  function usageThread(): Thread {
    return {
      ...thread(),
      model: 'claude-sonnet-4-6',
      usage: { inputTokens: 12_900_000, outputTokens: 211_000 },
    }
  }

  async function mountWithUsage(): Promise<HTMLElement> {
    const store = createStore({
      workspaceRoot: '/repo',
      projects: [{ id: 'project-1', name: 'Project', path: '/repo' }],
      activeProjectId: 'project-1',
      activeThreadId: 'thread-1',
      threads: [usageThread()],
    })
    const host = document.createElement('div')
    document.body.append(host)
    mountInputBar(host, store, createApi({ currentBranch: 'main' }))
    await settle()
    return host
  }

  it('has no separate counter: the wheel hover carries the in/out/cost split', async () => {
    const host = await mountWithUsage()

    assert.equal(host.querySelector('.footer-usage'), null)
    const wheel = host.querySelector<HTMLElement>('.context-wheel')
    assert.ok(wheel)
    assert.equal(wheel.hidden, false)

    const popover = host.querySelector<HTMLElement>('.context-wheel-popover')
    assert.ok(popover)
    assert.equal(popover.hidden, true)

    wheel.dispatchEvent(new Event('mouseenter'))
    assert.equal(popover.hidden, false)
    assert.match(popover.textContent, /Usage · 13\.1M tokens/)
    assert.match(popover.textContent, /Input\s*12\.9M/)
    assert.match(popover.textContent, /Output\s*211\.0k/)
    assert.match(popover.textContent, /Cost/)

    wheel.dispatchEvent(new Event('mouseleave'))
    assert.equal(popover.hidden, true)
  })

  it('does not toggle the popover on click', async () => {
    const host = await mountWithUsage()

    const wheel = host.querySelector<HTMLElement>('.context-wheel')
    assert.ok(wheel)
    wheel.click()
    await settle()

    const popover = host.querySelector<HTMLElement>('.context-wheel-popover')
    assert.equal(popover?.hidden, true)
  })

  it('shows the subagent-excluded total and explains delegated + free usage on hover (#2464)', async () => {
    // #2464: the counter used to fold subagent tokens into the headline, with
    // no explanation for why a local subagent's usage reads as free next to a
    // paid parent model.
    const seeded = usageThread()
    const withSubagent: Thread = {
      ...seeded,
      usage: {
        inputTokens: 12_900_000,
        outputTokens: 211_000,
        byModel: {
          'claude-sonnet-4-6': { inputTokens: 12_100_000, outputTokens: 196_000 },
          'lmstudio:qwen': { inputTokens: 800_000, outputTokens: 15_000 },
        },
      },
      messages: [
        {
          id: 'a1',
          role: 'assistant',
          content: '',
          createdAt: 1,
          toolCalls: [
            {
              id: 't1',
              name: 'explore',
              args: {},
              status: 'done',
              result: 'done',
              subagent: {
                id: 'sub-1',
                kind: 'explore',
                status: 'done',
                prompt: 'q',
                summary: null,
                messages: [],
                model: 'lmstudio:qwen',
                usage: { inputTokens: 800_000, outputTokens: 15_000 },
              },
            },
          ],
        },
      ],
    }
    const store = createStore({
      workspaceRoot: '/repo',
      projects: [{ id: 'project-1', name: 'Project', path: '/repo' }],
      activeProjectId: 'project-1',
      activeThreadId: 'thread-1',
      threads: [withSubagent],
    })
    const host = document.createElement('div')
    document.body.append(host)
    mountInputBar(host, store, createApi({ currentBranch: 'main' }))
    await settle()

    const wheel = host.querySelector<HTMLElement>('.context-wheel')
    assert.ok(wheel)
    const popover = host.querySelector<HTMLElement>('.context-wheel-popover')
    assert.ok(popover)
    wheel.dispatchEvent(new Event('mouseenter'))
    assert.equal(popover.hidden, false)
    // Excluding subagents: 12.1M in + 196.0k out, not the raw 13.1M thread total.
    assert.match(popover.textContent, /Usage · 12\.3M tokens/)
    assert.match(popover.textContent, /Excluding subagents/)
    assert.match(popover.textContent, /Whole thread/)
    assert.match(popover.textContent, /Input\s*12\.1M/)
    assert.match(popover.textContent, /Output\s*196\.0k/)
    assert.match(popover.textContent, /Subagents\s*1 run · 800\.0k in \/ 15\.0k out/)
    assert.match(popover.textContent, /Free: local model/)
  })
})

describe('input bar footer classifier use', () => {
  const classifierUse = {
    calls: 2,
    rows: [
      {
        subject: 'shell-scope' as const,
        engine: 'Kev 4B',
        calls: 2,
        verdicts: [{ label: 'sandbox', count: 2 }],
        noVerdict: 0,
        averageLatencyMs: 800,
        inputTokens: 0,
        outputTokens: 0,
      },
    ],
  }

  function mountWith(getThreadClassifierUse: ApiClient['usage']['getThreadClassifierUse']): {
    host: HTMLElement
    store: ReturnType<typeof createStore>
  } {
    const store = createStore({
      workspaceRoot: '/repo',
      projects: [{ id: 'project-1', name: 'Project', path: '/repo' }],
      activeProjectId: 'project-1',
      activeThreadId: 'thread-1',
      threads: [
        {
          ...thread(),
          model: 'claude-sonnet-4-6',
          usage: { inputTokens: 1200, outputTokens: 300 },
        },
      ],
    })
    const host = document.createElement('div')
    document.body.append(host)
    mountInputBar(host, store, createApi({ currentBranch: 'main', getThreadClassifierUse }))
    return { host, store }
  }

  it('asks main for the active thread and shows the classifiers in the hover', async () => {
    const asked: Array<[string, string]> = []
    const { host } = mountWith(async (projectId, threadId) => {
      asked.push([projectId, threadId])
      return classifierUse
    })
    await settle()

    assert.deepEqual(asked, [['project-1', 'thread-1']])
    const wheel = host.querySelector<HTMLElement>('.context-wheel')
    assert.ok(wheel)
    wheel.dispatchEvent(new Event('mouseenter'))
    const popover = host.querySelector<HTMLElement>('.context-wheel-popover')
    assert.match(popover?.textContent ?? '', /Classifiers · 2 calls/)
    assert.match(popover?.textContent ?? '', /Shell guard/)
    assert.match(popover?.textContent ?? '', /2 sandbox/)
  })

  it('does not re-ask on an unrelated footer refresh', async () => {
    let asks = 0
    const { host } = mountWith(async () => {
      asks += 1
      return classifierUse
    })
    await settle()
    const before = asks
    // Typing refreshes the footer; nothing that can add a classifier call moved.
    const input = host.querySelector<HTMLTextAreaElement>('.prompt-input')
    assert.ok(input)
    input.value = 'hello'
    input.dispatchEvent(new Event('input'))
    await settle()
    assert.equal(asks, before)
  })

  it('re-reads when the hover opens, so a call recorded after the last refresh shows', async () => {
    // The shell-tier shadow check records after its answer arrives, with no
    // message or status change to trigger a fetch.
    let asks = 0
    const { host } = mountWith(async () => {
      asks += 1
      return asks === 1 ? { calls: 0, rows: [] } : classifierUse
    })
    await settle()
    assert.equal(asks, 1)
    const wheel = host.querySelector<HTMLElement>('.context-wheel')
    assert.ok(wheel)
    wheel.dispatchEvent(new Event('mouseenter'))
    await settle()
    assert.equal(asks, 2)
    assert.match(
      host.querySelector('.context-wheel-popover')?.textContent ?? '',
      /Classifiers · 2 calls/,
    )
  })

  it('does not stack fetches while one is still in flight', async () => {
    let asks = 0
    const release: Array<() => void> = []
    const { host } = mountWith(
      () =>
        new Promise((resolve) => {
          asks += 1
          release.push(() => {
            resolve(classifierUse)
          })
        }),
    )
    await settle()
    const wheel = host.querySelector<HTMLElement>('.context-wheel')
    assert.ok(wheel)
    wheel.dispatchEvent(new Event('mouseenter'))
    wheel.dispatchEvent(new Event('focusin'))
    assert.equal(asks, 1, 'the mount fetch is still pending, so hover does not add another')
    for (const done of release) done()
    await settle()
    wheel.dispatchEvent(new Event('mouseenter'))
    assert.equal(asks, 2)
  })

  it('keeps guarding against stacked reads when a superseded fetch settles first', async () => {
    const asked: string[] = []
    const release = new Map<string, () => void>()
    const { host, store } = mountWith(
      (_projectId, threadId) =>
        new Promise((resolve) => {
          asked.push(threadId)
          release.set(threadId, () => {
            resolve(classifierUse)
          })
        }),
    )
    await settle()
    assert.deepEqual(asked, ['thread-1'])

    // Switch threads while the first read is still pending: a second read starts.
    store.setState({
      threads: [
        {
          ...thread(),
          model: 'claude-sonnet-4-6',
          usage: { inputTokens: 1200, outputTokens: 300 },
        },
        {
          ...thread(),
          id: 'thread-2',
          model: 'claude-sonnet-4-6',
          usage: { inputTokens: 1200, outputTokens: 300 },
        },
      ],
      activeThreadId: 'thread-2',
    })
    await settle()
    assert.deepEqual(asked, ['thread-1', 'thread-2'])

    // The superseded read settles while the newer one is still pending. Hovering
    // must not start a third read for the same thread.
    release.get('thread-1')?.()
    await settle()
    const wheel = host.querySelector<HTMLElement>('.context-wheel')
    assert.ok(wheel)
    wheel.dispatchEvent(new Event('mouseenter'))
    assert.deepEqual(asked, ['thread-1', 'thread-2'])

    release.get('thread-2')?.()
    await settle()
    wheel.dispatchEvent(new Event('mouseleave'))
    wheel.dispatchEvent(new Event('mouseenter'))
    assert.deepEqual(asked, ['thread-1', 'thread-2', 'thread-2'])
  })

  it('asks once more when the hover opens during a read it did not start', async () => {
    const release: Array<(use: typeof classifierUse | { calls: number; rows: [] }) => void> = []
    const { host } = mountWith(
      () =>
        new Promise((resolve) => {
          release.push(resolve)
        }),
    )
    await settle()
    assert.equal(release.length, 1, 'the mount read is pending')

    // The pending read began before whatever the shadow check records next, so
    // a hover during it must not rely on that answer alone.
    const wheel = host.querySelector<HTMLElement>('.context-wheel')
    assert.ok(wheel)
    wheel.dispatchEvent(new Event('mouseenter'))
    wheel.dispatchEvent(new Event('focusin'))
    assert.equal(release.length, 1, 'no second read while the first is pending')

    release[0]?.({ calls: 0, rows: [] })
    await settle()
    assert.equal(release.length, 2, 'one follow-up read after it settles')

    // That follow-up was started by the hover, so another hover event adds nothing.
    wheel.dispatchEvent(new Event('mouseenter'))
    release[1]?.(classifierUse)
    await settle()
    assert.equal(release.length, 2)
    assert.match(
      host.querySelector('.context-wheel-popover')?.textContent ?? '',
      /Classifiers · 2 calls/,
    )
  })

  it('shows no classifier section when the thread asked none', async () => {
    const { host } = mountWith(async () => ({ calls: 0, rows: [] }))
    await settle()
    const wheel = host.querySelector<HTMLElement>('.context-wheel')
    assert.ok(wheel)
    wheel.dispatchEvent(new Event('mouseenter'))
    assert.doesNotMatch(
      host.querySelector('.context-wheel-popover')?.textContent ?? '',
      /Classifiers/,
    )
  })

  it("drops one project's figures when another project reuses the thread id and its fetch fails", async () => {
    const { host, store } = mountWith(async (projectId) => {
      if (projectId === 'project-1') return classifierUse
      throw new Error('boom')
    })
    await settle()
    const wheel = host.querySelector<HTMLElement>('.context-wheel')
    assert.ok(wheel)
    wheel.dispatchEvent(new Event('mouseenter'))
    assert.match(
      host.querySelector('.context-wheel-popover')?.textContent ?? '',
      /Classifiers · 2 calls/,
    )

    // Same thread id, different project: the first project's report must not linger.
    store.setState({
      projects: [
        { id: 'project-1', name: 'Project', path: '/repo' },
        { id: 'project-2', name: 'Other', path: '/other' },
      ],
      activeProjectId: 'project-2',
    })
    await settle()
    wheel.dispatchEvent(new Event('mouseenter'))
    assert.doesNotMatch(
      host.querySelector('.context-wheel-popover')?.textContent ?? '',
      /Classifiers/,
    )
  })

  it('survives a failed fetch without breaking the hover', async () => {
    const { host } = mountWith(async () => {
      throw new Error('boom')
    })
    await settle()
    const wheel = host.querySelector<HTMLElement>('.context-wheel')
    assert.ok(wheel)
    wheel.dispatchEvent(new Event('mouseenter'))
    assert.match(host.querySelector('.context-wheel-popover')?.textContent ?? '', /Usage ·/)
  })
})

describe('input bar context fit warning', () => {
  function contextFitStore(model: string): ReturnType<typeof createStore> {
    return createStore({
      workspaceRoot: '/repo',
      projects: [{ id: 'project-1', name: 'Project', path: '/repo' }],
      activeProjectId: 'project-1',
      activeThreadId: 'thread-1',
      threads: [{ ...thread(), model }],
    })
  }

  function estimate(
    totalTokens: number,
    contextWindow: number,
  ): ApiClient['agent']['estimateContext'] {
    return async () => ({
      segments: [{ key: 'history' as const, label: 'Conversation', tokens: totalTokens }],
      totalTokens,
      contextWindow,
    })
  }

  async function mountWithEstimate(
    model: string,
    totalTokens: number,
    contextWindow: number,
  ): Promise<HTMLElement> {
    const host = document.createElement('div')
    document.body.append(host)
    mountInputBar(
      host,
      contextFitStore(model),
      createApi({ currentBranch: 'main', estimateContext: estimate(totalTokens, contextWindow) }),
    )
    await settle()
    await flush()
    return host
  }

  it('explains an overflowing thread and offers the model picker', async () => {
    const host = await mountWithEstimate('gpt-4o-mini', 240_000, 128_000)

    const warning = host.querySelector<HTMLElement>('.composer-context-warning')
    assert.ok(warning)
    assert.equal(warning.hidden, false)
    assert.match(warning.textContent, /no longer fits “GPT-4o mini”/)
    assert.match(warning.textContent, /240K tokens/)
    assert.match(warning.textContent, /context window holds 128K/)
    assert.match(warning.textContent, /Pick a model with a larger context window/)
    assert.ok(warning.classList.contains('is-over'))

    const menu = host.querySelector<HTMLElement>('.model-picker-menu')
    assert.ok(menu)
    assert.equal(menu.hidden, true)
    host.querySelector<HTMLButtonElement>('.composer-context-model-btn')?.click()
    await flush()
    assert.equal(menu.hidden, false, 'the action opens the model picker rather than just advising')
  })

  it('warns before the window is full, without the overflow styling', async () => {
    const host = await mountWithEstimate('gpt-4o-mini', 121_600, 128_000)

    const warning = host.querySelector<HTMLElement>('.composer-context-warning')
    assert.ok(warning)
    assert.equal(warning.hidden, false)
    assert.match(warning.textContent, /already fills 95% of the 128K context window/)
    assert.equal(warning.classList.contains('is-over'), false)
  })

  it('points local models at their load-time context length', async () => {
    const host = await mountWithEstimate('lmstudio:qwen3-4b', 12_000, 8000)

    const warning = host.querySelector<HTMLElement>('.composer-context-warning')
    assert.ok(warning)
    assert.equal(warning.hidden, false)
    assert.match(warning.textContent, /“Qwen3 4B · local”/)
    assert.match(warning.textContent, /“Context Length” in LM Studio/)
  })

  it('stays hidden while the thread fits', async () => {
    const host = await mountWithEstimate('gpt-4o-mini', 12_000, 128_000)

    assert.equal(host.querySelector<HTMLElement>('.composer-context-warning')?.hidden, true)
  })
})

describe('input bar context wheel across a model change', () => {
  const ACP_MODEL = 'acp:claude-acp#opus'

  function breakdown(totalTokens: number): ContextBreakdown {
    return {
      segments: [{ key: 'system', label: 'System prompt', tokens: totalTokens }],
      totalTokens,
      contextWindow: 200_000,
    }
  }

  function mount(
    model: string,
    estimateContext: ApiClient['agent']['estimateContext'],
  ): { host: HTMLElement; store: ReturnType<typeof createStore>; api: ApiClient } {
    const store = createStore({
      workspaceRoot: '/repo',
      projects: [{ id: 'project-1', name: 'Project', path: '/repo' }],
      activeProjectId: 'project-1',
      activeThreadId: 'thread-1',
      threads: [{ ...thread(), model }],
    })
    const api = createApi({ currentBranch: 'main', estimateContext })
    const host = document.createElement('div')
    document.body.append(host)
    mountInputBar(host, store, api)
    return { host, store, api }
  }

  function wheel(host: HTMLElement): HTMLElement {
    const found = host.querySelector<HTMLElement>('.context-wheel')
    assert.ok(found)
    return found
  }

  it('drops the auto:* estimate when the dynamic default resolves to an ACP route', async () => {
    const calls: string[] = []
    const { host, store, api } = mount('auto:balanced', async (_projectId, _threadId, payload) => {
      calls.push(payload)
      return breakdown(30_000)
    })
    await flush()
    await flush()
    assert.equal(wheel(host).hidden, false)
    assert.ok(wheel(host).classList.contains('has-breakdown'))

    // The best-value resolver commits its route without going through the picker.
    commitThreadModelSelection(store, api, 'thread-1', 'auto', 'auto:balanced', ACP_MODEL)
    await flush()
    await flush()

    // ACP owns its prompt, so no Copse-native figure survives: no empty ring
    // whose hover quotes the auto:balanced estimate.
    assert.equal(wheel(host).hidden, true)
    assert.equal(calls.length, 1, 'ACP never asks main for a native estimate')
  })

  it('re-estimates when the dynamic default resolves to another native model', async () => {
    const payloads: string[] = []
    const { host, store, api } = mount('auto:balanced', async (_projectId, _threadId, payload) => {
      payloads.push(payload)
      return breakdown(30_000)
    })
    await flush()
    await flush()

    commitThreadModelSelection(store, api, 'thread-1', 'auto', 'auto:balanced', 'gpt-4o-mini')
    await flush()
    await flush()

    assert.equal(payloads.length, 2)
    assert.match(payloads[1] ?? '', /"model":"gpt-4o-mini"/)
    assert.ok(wheel(host).classList.contains('has-breakdown'))
  })

  it('ignores an estimate that lands after the thread moves to an ACP model', async () => {
    const pending = deferred<ContextBreakdown>()
    const { host, store, api } = mount('gpt-4o-mini', () => pending.promise)
    await flush()

    commitThreadModelSelection(store, api, 'thread-1', 'user', 'gpt-4o-mini', ACP_MODEL)
    await flush()
    pending.resolve(breakdown(30_000))
    await flush()
    await flush()

    assert.equal(wheel(host).hidden, true)
  })

  it('is busy only while an estimate is due, including after a failed reply', async () => {
    const replies = [deferred<ContextBreakdown>(), deferred<ContextBreakdown>()]
    let call = 0
    const { host } = mount('gpt-4o-mini', () => {
      const reply = replies[call]
      call += 1
      assert.ok(reply)
      return reply.promise
    })
    assert.equal(wheel(host).getAttribute('aria-busy'), 'true', 'busy while scheduled')
    await flush()
    assert.equal(call, 1)
    assert.equal(wheel(host).getAttribute('aria-busy'), 'true', 'busy while in flight')

    replies[0]?.resolve(breakdown(30_000))
    await flush()
    await flush()
    assert.ok(wheel(host).classList.contains('has-breakdown'))
    assert.equal(wheel(host).hasAttribute('aria-busy'), false, 'settled once the reply lands')
  })

  it('stays busy for a newer estimate when a superseded reply lands', async () => {
    const replies = [deferred<ContextBreakdown>(), deferred<ContextBreakdown>()]
    let call = 0
    const { host, store } = mount('gpt-4o-mini', () => {
      const reply = replies[call]
      call += 1
      assert.ok(reply)
      return reply.promise
    })
    await flush()
    assert.equal(call, 1)

    // A finished run re-estimates while the first reply is still due.
    store.emit('thread_status_changed', 'thread-1', 'idle')
    await flush()
    assert.equal(call, 2)

    replies[0]?.resolve(breakdown(10_000))
    await flush()
    await flush()
    assert.equal(wheel(host).getAttribute('aria-busy'), 'true', 'the newer request is still due')

    replies[1]?.reject(new Error('main is gone'))
    await flush()
    await flush()
    assert.equal(wheel(host).hasAttribute('aria-busy'), false, 'a failed reply settles too')
  })

  it('settles when the native reply lands after a move to an ACP model', async () => {
    const pending = deferred<ContextBreakdown>()
    const { host, store, api } = mount('gpt-4o-mini', () => pending.promise)
    await flush()
    assert.equal(wheel(host).getAttribute('aria-busy'), 'true')

    commitThreadModelSelection(store, api, 'thread-1', 'user', 'gpt-4o-mini', ACP_MODEL)
    await flush()
    await flush()
    // The native reply is still due until main answers; then it settles unused.
    pending.resolve(breakdown(30_000))
    await flush()
    await flush()
    assert.equal(wheel(host).hasAttribute('aria-busy'), false, 'ACP owns the figures')
    assert.equal(wheel(host).hidden, true)
  })
})

describe('next-step tab complete in the composer', () => {
  function mountWithHint(
    hint: string | null,
    clientActions?: ApiClient['clientActions'],
  ): {
    host: HTMLElement
    store: ReturnType<typeof createStore>
    runs: Array<Parameters<ApiClient['agent']['run']>>
  } {
    const store = createStore({
      workspaceRoot: '/repo',
      projects: [{ id: 'project-1', name: 'Project', path: '/repo' }],
      activeProjectId: 'project-1',
      activeThreadId: 'thread-1',
      threads: [thread()],
    })
    const runs: Array<Parameters<ApiClient['agent']['run']>> = []
    const base = createApi({
      currentBranch: 'main',
      onRun: async (...args) => {
        runs.push(args)
      },
    })
    const api: ApiClient = {
      ...base,
      clientActions: clientActions ?? base.clientActions,
      settings: {
        ...base['settings'],
        get: (key: string) =>
          Promise.resolve(key === 'nextStepSuggestionEnabled' ? true : undefined),
      },
      agent: {
        ...base['agent'],
        suggestNextStep: () => Promise.resolve(hint),
      },
    }
    const host = document.createElement('div')
    document.body.append(host)
    mountInputBar(host, store, api)
    return { host, store, runs }
  }

  function finishTurn(store: ReturnType<typeof createStore>): void {
    addMessage(store, 'thread-1', 'user', 'fix the parser bug')
    addMessage(store, 'thread-1', 'assistant', 'Fixed it in parser.ts.')
    store.emit('thread_status_changed', 'thread-1', 'idle')
  }

  it('shows the hint as the placeholder with the Tab marker after a turn', async () => {
    const { host, store } = mountWithHint('Run the tests to verify the fix')
    await settle()
    finishTurn(store)
    await flush()

    const composer = host.querySelector<HTMLElement>('.prompt-input')
    assert.ok(composer)
    assert.equal(composer.getAttribute('data-placeholder'), 'Run the tests to verify the fix')
    assert.equal(composer.hasAttribute('data-next-step'), true)
    assert.equal(
      composer.getAttribute('aria-description'),
      'Press Tab to insert: Run the tests to verify the fix',
    )
  })

  it('keyboard Tab inserts the hint without sending and spends the offer', async () => {
    const { host, store, runs } = mountWithHint('Run the tests to verify the fix')
    await settle()
    finishTurn(store)
    await flush()

    const composer = host.querySelector<HTMLElement>('.prompt-input')
    assert.ok(composer)
    composer.dispatchEvent(
      new window.KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true }),
    )
    await flush()

    assert.equal(composer.textContent, 'Run the tests to verify the fix')
    assert.equal(runs.length, 0)
    assert.equal(composer.getAttribute('data-placeholder'), 'Message…')
    assert.equal(composer.hasAttribute('data-next-step'), false)
  })

  it('a paired Tab action submits its exact suggestion once through the normal composer path', async () => {
    const hint = 'Run the tests to verify the fix'
    let offered: ClientActionOffer | null = null
    let invoke: (command: ClientActionCommand) => void = () => {}
    const replies: boolean[] = []
    const { host, store, runs } = mountWithHint(hint, {
      publish: async (value) => {
        offered = value
      },
      claim: async () => true,
      reply: async (_id, accepted) => {
        replies.push(accepted)
      },
      onInvoke: (handler) => {
        invoke = handler
        return (): void => {}
      },
    })
    await settle()
    finishTurn(store)
    await flush()
    const reference = (): ClientActionCommand => {
      assert.ok(offered)
      return {
        id: crypto.randomUUID(),
        expiresAt: Date.now() + 3000,
        projectId: offered.projectId,
        threadId: offered.threadId,
        revision: offered.revision,
        actionId: 'next-step',
      }
    }
    const command = reference()
    invoke(command)
    await flush()
    await flush()
    assert.equal(runs.length, 1)
    assert.deepEqual(runs[0]?.slice(0, 2), ['project-1', 'thread-1'])
    assert.deepEqual(
      getThreadById(store, 'thread-1')
        ?.messages.filter((m) => m.role === 'user')
        .map((m) => m.content),
      ['fix the parser bug', hint],
    )
    assert.equal(host.querySelector('.prompt-input')?.textContent, '')
    invoke(command)
    await flush()
    assert.equal(runs.length, 1)
    assert.deepEqual(replies, [true, false])
  })

  it('Tab in a composer with typed text keeps its default behavior', async () => {
    const { host, store } = mountWithHint('Run the tests to verify the fix')
    await settle()
    finishTurn(store)
    await flush()

    const composer = host.querySelector<HTMLElement>('.prompt-input')
    assert.ok(composer)
    composer.textContent = 'my own plan'
    const event = new window.KeyboardEvent('keydown', {
      key: 'Tab',
      bubbles: true,
      cancelable: true,
    })
    composer.dispatchEvent(event)
    await flush()

    assert.equal(event.defaultPrevented, false)
    assert.equal(composer.textContent, 'my own plan')
  })

  it('keeps the plain placeholder when the model offers nothing', async () => {
    const { host, store } = mountWithHint(null)
    await settle()
    finishTurn(store)
    await flush()

    const composer = host.querySelector<HTMLElement>('.prompt-input')
    assert.ok(composer)
    assert.equal(composer.getAttribute('data-placeholder'), 'Message…')
    assert.equal(composer.hasAttribute('data-next-step'), false)
  })
})

describe('input bar stacking order', () => {
  async function mountBar(): Promise<HTMLElement> {
    const store = createStore({
      workspaceRoot: '/repo',
      projects: [{ id: 'project-1', name: 'Project', path: '/repo' }],
      activeProjectId: 'project-1',
      activeThreadId: 'thread-1',
      threads: [thread()],
    })
    const host = document.createElement('div')
    host.id = 'input-bar'
    document.body.append(host)
    mountInputBar(host, store, createApi({ currentBranch: 'main' }))
    await settle()
    return host
  }

  it('leads with the advisory strips and puts attachments under the draft', async () => {
    const host = await mountBar()
    // The card itself, up to the footer. Trailing children (the portrait panel
    // bar, the mention pickers) are overlays parked on the same host.
    const order = Array.from(host.children)
      .map((child) => child.className.split(' ')[0])
      .slice(0, 12)

    assert.deepEqual(order, [
      'guarded-yolo-banner',
      'container-run-banner',
      'composer-branch-warning',
      'composer-dirty-warning',
      'composer-checkout-error',
      'composer-image-warning',
      'composer-context-warning',
      'follow-up-suggestions',
      // Running pane recordings, then the draft's attachments.
      'attachment-chips',
      'attachment-chips',
      'input-row',
      'input-footer',
    ])
  })

  it('moves the rounded top edge to whichever strip is actually showing', async () => {
    const host = await mountBar()
    const banner = host.querySelector<HTMLElement>('.guarded-yolo-banner')
    const branchWarning = host.querySelector<HTMLElement>('.composer-branch-warning')
    assert.ok(banner)
    assert.ok(branchWarning)

    // Every strip down, so nothing claims the edge — the draft box rounds itself.
    assert.equal(host.querySelectorAll('.is-composer-top').length, 0)

    // The branch guard alone: it is DOM-second but visually first.
    branchWarning.hidden = false
    await settle()
    assert.equal(banner.classList.contains('is-composer-top'), false)
    assert.equal(branchWarning.classList.contains('is-composer-top'), true)

    // Guarded YOLO joins it and takes the edge back, being above it.
    banner.hidden = false
    await settle()
    assert.equal(banner.classList.contains('is-composer-top'), true)
    assert.equal(branchWarning.classList.contains('is-composer-top'), false)

    banner.hidden = true
    await settle()
    assert.equal(branchWarning.classList.contains('is-composer-top'), true)
  })
})

describe('input bar container target', () => {
  it('mounts on a restored thread whose last turn is a container run, offering the container', async () => {
    // The picker reads the run back from the thread's card, so the composer
    // offers the container after a restart too; its first update runs from
    // the control's own mount, before the rest of the bar exists.
    const progress: ContainerRunProgress = {
      threadId: 'thread-1',
      runtimeId: 'run-1',
      phase: 'finished',
      startedAt: 1_000,
      finishedAt: 2_000,
      prompt: 'Fix the lint backlog',
      model: 'claude-sonnet-4-6',
      egressAllowlist: ['api.anthropic.com:443'],
      credential: 'key',
      log: [],
      warnings: [],
      checkout: null,
      record: null,
      error: null,
      continuedFrom: null,
    }
    const restored: Thread = {
      ...thread(),
      messages: [
        { id: 'u1', role: 'user', content: 'Fix the lint backlog', toolCalls: [], createdAt: 1 },
        {
          id: 'a1',
          role: 'assistant',
          content: '',
          toolCalls: [containerRunToolCall(progress)],
          createdAt: 2,
        },
      ],
    }
    const store = createStore({
      workspaceRoot: '/repo',
      projects: [{ id: 'project-1', name: 'Project', path: '/repo' }],
      activeProjectId: 'project-1',
      activeThreadId: 'thread-1',
      threads: [restored],
    })
    const host = document.createElement('div')
    host.id = 'input-bar'
    document.body.append(host)
    mountInputBar(host, store, createApi({ currentBranch: 'main', containerRunsEnabled: true }))
    await flush()
    const picker = host.querySelector<HTMLSelectElement>('.composer-target')
    assert.ok(picker)
    assert.equal(picker.hidden, false)
    assert.equal(picker.value, 'container')
  })

  it('offers neither the menu entry nor the picker while the experimental setting is off', async () => {
    const store = createStore({
      workspaceRoot: '/repo',
      projects: [{ id: 'project-1', name: 'Project', path: '/repo' }],
      activeProjectId: 'project-1',
      activeThreadId: 'thread-1',
      threads: [thread()],
    })
    const host = document.createElement('div')
    host.id = 'input-bar'
    document.body.append(host)
    mountInputBar(host, store, createApi({ currentBranch: 'main' }))
    await flush()
    const trigger = host.querySelector<HTMLButtonElement>('.footer-overflow-trigger')
    assert.ok(trigger)
    trigger.click()
    await settle()
    const labels = [...host.querySelectorAll('.footer-overflow-item')].map((item) =>
      item.textContent.trim(),
    )
    assert.ok(!labels.includes('Run unattended in a container…'), labels.join(', '))
    assert.equal(host.querySelector<HTMLSelectElement>('.composer-target')?.hidden, true)
  })
})

describe('composer Send now shortcuts', () => {
  for (const keys of [['Enter'], ['x', 's']]) {
    it(`sends an existing queue using Ctrl+${keys.join(' Ctrl+')}`, async () => {
      const running = thread()
      running.status = 'running'
      running.pendingMessages = [
        { messageId: 'queued', payload: { content: 'follow up' }, createdAt: 1 },
      ]
      const aborts: Array<[string, string | undefined]> = []
      const store = createStore({
        workspaceRoot: '/repo',
        projects: [{ id: 'project-1', name: 'Project', path: '/repo' }],
        activeProjectId: 'project-1',
        activeThreadId: running.id,
        threads: [running],
      })
      const host = document.createElement('div')
      document.body.append(host)
      mountInputBar(
        host,
        store,
        createApi({
          currentBranch: 'main',
          onAbort: async (id, reason) => {
            aborts.push([id, reason])
          },
        }),
      )
      await settle()
      const composer = host.querySelector<HTMLElement>('.prompt-input')
      assert.ok(composer)
      for (const key of keys)
        composer.dispatchEvent(
          new window.KeyboardEvent('keydown', {
            key,
            ctrlKey: true,
            bubbles: true,
            cancelable: true,
          }),
        )
      await flush()
      assert.deepEqual(aborts, [[running.id, 'send_now']])
      assert.equal(store.getState().threads[0]?.pendingMessages?.length, 1)
    })
  }

  it('queues plain Enter without interrupting, and Ctrl+Enter sends a drafted follow-up', async () => {
    const running = thread('main')
    running.status = 'running'
    running.worktreeChoice = 'shared'
    running.messages = [{ id: 'old', role: 'user', content: 'start', createdAt: 1, toolCalls: [] }]
    const aborts: Array<[string, string | undefined]> = []
    const store = createStore({
      workspaceRoot: '/repo',
      projects: [{ id: 'project-1', name: 'Project', path: '/repo' }],
      activeProjectId: 'project-1',
      activeThreadId: running.id,
      threads: [running],
    })
    const host = document.createElement('div')
    document.body.append(host)
    mountInputBar(
      host,
      store,
      createApi({
        currentBranch: 'main',
        onAbort: async (id, reason) => {
          aborts.push([id, reason])
        },
      }),
    )
    await settle()
    const composer = host.querySelector<HTMLElement>('.prompt-input')
    assert.ok(composer)
    composer.textContent = 'queue this'
    composer.dispatchEvent(new Event('input', { bubbles: true }))
    composer.dispatchEvent(
      new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }),
    )
    await flush()
    assert.deepEqual(aborts, [])
    assert.equal(store.getState().threads[0]?.pendingMessages?.length, 1)
    composer.textContent = 'send this now'
    composer.dispatchEvent(new Event('input', { bubbles: true }))
    composer.dispatchEvent(
      new window.KeyboardEvent('keydown', {
        key: 'Enter',
        ctrlKey: true,
        bubbles: true,
        cancelable: true,
      }),
    )
    await flush()
    assert.deepEqual(aborts, [[running.id, 'send_now']])
    assert.equal(
      store.getState().threads[0]?.pendingMessages?.[0]?.payload.content,
      'send this now',
    )
  })
})

describe('composer thread scope', () => {
  it('follows the active thread from setState alone, but not drafts or other threads', async () => {
    const active = thread()
    const other: Thread = { ...thread(), id: 'thread-2', title: 'Other thread' }
    const store = createStore({
      workspaceRoot: '/repo',
      projects: [{ id: 'project-1', name: 'Project', path: '/repo' }],
      activeProjectId: 'project-1',
      activeThreadId: active.id,
      threads: [active, other],
    })
    const runReads: string[] = []
    const base = createApi({ currentBranch: 'main' })
    const api: ApiClient = {
      ...base,
      container: {
        ...base.container,
        getRun: async (threadId) => {
          runReads.push(threadId)
          return null
        },
      },
    }
    const host = document.createElement('div')
    document.body.append(host)
    mountInputBar(host, store, api)
    await new Promise((resolve) => setTimeout(resolve, 0))
    const settled = runReads.length

    // Another thread's rename (which still emits threads_changed), this
    // thread's draft autosave and its own update re-read no container run:
    // that is per thread, so only a switch reads it again.
    setThreadTitle(store, other.id, 'Renamed elsewhere')
    setThreadDraftPrompt(store, active.id, 'half a thought')
    setThreadTitle(store, active.id, 'Renamed here')
    await new Promise((resolve) => setTimeout(resolve, 0))
    assert.equal(runReads.length, settled, 'no container run re-read')

    // The active thread's queue grows: the indicator follows, with no event.
    store.setState({
      threads: store.getState().threads.map((t) =>
        t.id === active.id
          ? {
              ...t,
              pendingMessages: [{ messageId: 'q1', payload: { content: 'next' }, createdAt: 2 }],
            }
          : t,
      ),
    })
    const indicator = host.querySelector<HTMLElement>('.footer-queue')
    assert.ok(indicator)
    assert.equal(indicator.hidden, false)
    assert.equal(indicator.textContent, '1 queued')

    // A bare selection change re-reads the new thread's run.
    store.setState({ activeThreadId: other.id })
    await new Promise((resolve) => setTimeout(resolve, 0))
    assert.equal(runReads.at(-1), other.id)
  })
})

describe('input bar skills across a workspace switch', () => {
  it('lists skills again when setState alone selects another project', async () => {
    let listCalls = 0
    const store = createStore({
      workspaceRoot: '/repo',
      projects: [
        { id: 'project-1', name: 'Project', path: '/repo' },
        { id: 'project-2', name: 'Other', path: '/other' },
      ],
      activeProjectId: 'project-1',
      activeThreadId: 'thread-1',
      threads: [thread()],
    })
    const host = document.createElement('div')
    document.body.append(host)
    const inputBar = mountInputBar(
      host,
      store,
      createApi({
        currentBranch: 'main',
        listSkills: async () => {
          listCalls += 1
          return []
        },
      }),
    )
    try {
      await flush()
      const mountCalls = listCalls
      assert.ok(mountCalls >= 1, 'mount primes the skills cache')

      // No store event: the selection alone must reach the composer.
      store.setState({ activeProjectId: 'project-2', workspaceRoot: '/other' })
      assert.equal(listCalls, mountCalls + 1, 'the workspace switch lists skills again')

      store.setState({ activeProjectId: 'project-2', workspaceRoot: '/other' })
      assert.equal(listCalls, mountCalls + 1, 'an unchanged workspace does not refetch')
    } finally {
      inputBar.unmount()
    }
  })
})
