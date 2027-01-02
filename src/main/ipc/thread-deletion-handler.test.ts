import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import Module, { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import type { Thread } from '@shared/types'

// Exercise the registered IPC boundary against a disposable disk store. Only
// the Electron transport and human choice are replaced, never a live window.
test('threads:delete distinguishes pristine cleanup from reviewed resource deletion', async (t) => {
  const require = createRequire(import.meta.url)
  const electronPath = require.resolve('electron')
  const prior = require.cache[electronPath]
  const root = mkdtempSync(join(tmpdir(), 'copse-thread-deletion-'))
  const saved = process.env['COPSE_WORKSPACE_DIR']
  process.env['COPSE_WORKSPACE_DIR'] = root
  const shim = await import('../../sidecar/electron-shim/index.ts')
  const mod = new Module(electronPath)
  let allow = false
  const reviews: string[] = []
  mod.exports = {
    ...shim,
    dialog: {
      ...shim.dialog,
      showMessageBox: async (
        _owner: unknown,
        options: { detail: string },
      ): Promise<{ response: number; checkboxChecked: boolean }> => {
        reviews.push(options.detail)
        return { response: allow ? 1 : 0, checkboxChecked: false }
      },
    },
  }
  require.cache[electronPath] = mod
  t.after(() => {
    if (prior) require.cache[electronPath] = prior
    else Reflect.deleteProperty(require.cache, electronPath)
    if (saved === undefined) delete process.env['COPSE_WORKSPACE_DIR']
    else process.env['COPSE_WORKSPACE_DIR'] = saved
    rmSync(root, { recursive: true, force: true })
  })
  const { BrowserWindow } = await import('electron')
  const { registerThreadHandlers } = await import('./thread-handlers.ts')
  const { createThreadActionAssessor } = await import('../services/thread-action-assessment.ts')
  const { ThreadAutoArchive } = await import('../services/thread-auto-archive.ts')
  const { configureThreadStore } = await import('@copse/thread-store/environment.ts')
  const { createThread, getProjectThread } = await import('../services/thread-store.ts')
  const { deferApproval } = await import('../services/security/deferred-approval-store.ts')
  const pid = 'blank-close-project'
  configureThreadStore({ workspaceRoot: () => root, listProjectIds: () => [pid] })
  t.after(() => {
    configureThreadStore()
  })
  const owner = new BrowserWindow({ show: true })
  const stops: string[] = []
  const forgotten: string[] = []
  const slots: string[] = []
  let occupied = false
  let busy = false
  let failCleanup = false
  const resumed: string[] = []
  let race = false
  const archive: import('../services/thread-archiving.ts').ThreadArchivingRuntime = {
    isAgentActive: () => false,
    begin: (_pid, id) => {
      if (busy) return false
      slots.push(id)
      if (race) occupied = true
      return true
    },
    end: (_pid, id) => {
      assert.equal(slots.pop(), id)
    },
    stopAgent: async () => assert.fail('blank must not stop work'),
  }
  registerThreadHandlers(owner, {
    threadArchivingRuntime: archive,
    notifyAutoArchive: () => {},
    autoArchive: new ThreadAutoArchive({ ...archive, isViewed: (): boolean => false }),
    actionAssessor: createThreadActionAssessor(() => false),
    threadHistoryEditRuntime: {
      begin: (p, id) => archive.begin(p, id),
      end: (p, id) => {
        archive.end(p, id)
      },
      forgetAgentHistory: () => {},
    },
    threadDeletionRuntime: {
      hasExternalWork: () => occupied,
      stopAndWaitForAgent: async (_pid, id) => {
        if (failCleanup) throw new Error('synthetic cleanup failure')
        stops.push(id)
      },
      resumeAfterFailedDeletion: (_pid, id) => {
        resumed.push(id)
      },
      forgetAgentHistory: (_pid, id) => {
        forgotten.push(id)
      },
    },
  })
  const seed = async (id: string, extra: Partial<Thread> = {}): Promise<void> => {
    await createThread(
      pid,
      {
        id,
        title: 'New Thread',
        status: 'idle',
        messages: [],
        usage: { inputTokens: 0, outputTokens: 0 },
        createdAt: 1,
        updatedAt: 1,
        ...extra,
      },
      { source: 'renderer' },
    )
  }
  const invoke = (id: string, mode?: string): Promise<unknown> =>
    shim.sidecarInternals.dispatchInvoke(owner.id, 'threads:delete', [pid, id, mode])
  const pristine = 'blank-only'
  const refused = /not an unused new thread/
  await seed('empty')
  await assert.rejects(invoke('empty', 'other'))
  busy = true
  await assert.rejects(invoke('empty', pristine), refused)
  busy = false
  race = true
  await assert.rejects(invoke('empty', pristine), refused)
  race = false
  await assert.rejects(invoke('empty', pristine), refused)
  occupied = false
  assert.ok(await getProjectThread(pid, 'empty'))
  await invoke('empty', pristine)
  assert.equal(await getProjectThread(pid, 'empty'), null)
  await seed('deferred')
  await deferApproval(
    { threadId: 'deferred', kind: 'shell', title: 'Synthetic pending request', subject: 'Fixture' },
    { projectId: pid },
  )
  const { __testInjectTerminalSession, hasTerminalSessions, destroyTerminalSessionsForOwner } =
    await import('../services/exec/terminal-service.ts')
  await seed('terminal')
  __testInjectTerminalSession({
    ownerId: owner.id,
    label: 'Synthetic',
    threadId: 'terminal',
    outputText: '',
    hasActivity: false,
  })
  try {
    await assert.rejects(invoke('terminal', pristine), refused)
    assert.equal(hasTerminalSessions('terminal'), true)
    assert.ok(await getProjectThread(pid, 'terminal'))
  } finally {
    destroyTerminalSessionsForOwner(owner.id)
  }
  await seed('default-model', { model: 'claude-sonnet-4-6' })
  await invoke('default-model', pristine)
  assert.equal(await getProjectThread(pid, 'default-model'), null)
  await seed('draft', { draftPrompt: 'Keep my draft' })
  await seed('history', {
    messages: [
      { role: 'user', id: 'u', content: 'Keep this message', createdAt: 1, toolCalls: [] },
    ],
  })
  await seed('side', {
    title: 'Saved child',
    sideChat: { parentThreadId: 'history', anchorMessageId: 'u' },
  })
  await seed('archived', {
    title: 'Archived child',
    archivedAt: 2,
    sideChat: { parentThreadId: 'history', anchorMessageId: 'u' },
  })
  // Links can outlive a transcript edit. The parent record alone looks pristine.
  await seed('linked')
  await seed('linked-child', { sideChat: { parentThreadId: 'linked', anchorMessageId: 'old' } })
  await seed('hidden-parent')
  await seed('hidden-child', {
    archivedAt: 2,
    sideChat: { parentThreadId: 'hidden-parent', anchorMessageId: 'old' },
  })
  await seed('other')
  for (const id of ['deferred', 'draft', 'history', 'side', 'linked', 'hidden-parent']) {
    await assert.rejects(invoke(id, pristine), refused)
    assert.ok(await getProjectThread(pid, id))
  }
  assert.deepEqual(slots, [])
  assert.deepEqual(stops, [])
  assert.equal(reviews.length, 0)
  await assert.rejects(invoke('history'), /cancelled/)
  assert.equal(reviews.length, 1)
  assert.match(reviews[0] ?? '', /Thread: history/)
  assert.equal((await getProjectThread(pid, 'history'))?.messages[0]?.content, 'Keep this message')
  assert.ok(await getProjectThread(pid, 'side'))
  assert.ok(await getProjectThread(pid, 'linked-child'))
  assert.ok(await getProjectThread(pid, 'hidden-child'))
  // A cleanup failure on the ordinary reviewed path must not spend another
  // thread's consent or initiate a second deletion.
  allow = true
  failCleanup = true
  await assert.rejects(invoke('history'), /synthetic cleanup failure/)
  assert.deepEqual(resumed, ['history'])
  assert.deepEqual(forgotten, [])
  assert.ok(await getProjectThread(pid, 'history'))
  assert.ok(await getProjectThread(pid, 'side'))
  failCleanup = false
  await invoke('history')
  assert.equal(reviews.length, 3)
  assert.deepEqual(stops, ['history'])
  assert.equal(await getProjectThread(pid, 'history'), null)
  assert.ok(await getProjectThread(pid, 'side'))
  // As before, the side chat is an independent, reviewed IPC operation.
  allow = false
  await assert.rejects(invoke('side'), /cancelled/)
  assert.ok(await getProjectThread(pid, 'side'))
  assert.deepEqual(stops, ['history'])
  allow = true
  await invoke('side')
  assert.equal(reviews.length, 5)
  assert.match(reviews[4] ?? '', /Thread: side/)
  assert.deepEqual(stops, ['history', 'side'])
  assert.deepEqual(forgotten, stops)
  assert.equal(await getProjectThread(pid, 'side'), null)
  assert.ok(await getProjectThread(pid, 'archived'))
  assert.ok(await getProjectThread(pid, 'other'))
  assert.equal((await getProjectThread(pid, 'draft'))?.draftPrompt, 'Keep my draft')
})
