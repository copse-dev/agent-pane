// Adding a local project offers, once, to trust it. Trust stays off unless the
// user says yes, and re-opening a project already in the list never asks again.
import '../../../tests/setup-dom.ts'
import { beforeEach, test } from 'node:test'
import assert from 'node:assert/strict'
import { createStore } from '@shared/store/store.ts'
import type { ApiClient } from '../../preload/api.d.ts'
import { createFakeApi } from '../fake-api.test-support.ts'
import { mountConfirmDialog } from '../views/confirm-dialog.ts'
import { addProject, resetProjectSwitchStateForTest } from './projects.ts'
import { __resetPersistenceForTest } from './persistence.ts'

async function flush(): Promise<void> {
  for (let tick = 0; tick < 10; tick++) await new Promise((done) => setTimeout(done, 0))
}

interface TrustState {
  trusted: boolean
  root: string
  trustCalls: boolean[]
  requests: (string | undefined)[]
  answer?: () => Promise<boolean>
  /** Another window switches the workspace right after the renderer's check. */
  switchAfterGet?: string
}

function untrustedAt(root: string): TrustState {
  return { trusted: false, root, trustCalls: [], requests: [] }
}

function makeApi(state: TrustState): ApiClient {
  const base = createFakeApi()
  return {
    ...base,
    workspace: {
      ...base.workspace,
      open: async () => state.root,
      get: async (): Promise<string> => {
        const seen = state.root
        if (state.switchAfterGet) state.root = state.switchAfterGet
        return seen
      },
      set: async (path) => path,
      isTrusted: async () => state.trusted,
      setTrusted: async (trusted, expectedRoot): Promise<never[]> => {
        state.requests.push(expectedRoot)
        if (state.answer && !(await state.answer())) {
          throw new Error('Workspace trust was not confirmed')
        }
        // Main refuses when the workspace moved; the offer always names its root.
        if (expectedRoot !== undefined && expectedRoot !== state.root) {
          throw new Error('workspace changed')
        }
        state.trustCalls.push(trusted)
        state.trusted = trusted
        return []
      },
    },
  }
}

const confirmMessage = (): string =>
  document.querySelector('#confirm-dialog .confirm-dialog-message')?.textContent ?? ''

beforeEach(() => {
  document.body.innerHTML = ''
  mountConfirmDialog()
  resetProjectSwitchStateForTest()
  __resetPersistenceForTest()
})

test('offers one main-process confirmation without a renderer dialog', async () => {
  const state = untrustedAt('/new')
  const store = createStore({ projects: [] })
  let answer: (approved: boolean) => void = () => assert.fail('Main did not request trust')
  state.answer = (): Promise<boolean> =>
    new Promise((resolve) => {
      answer = resolve
    })
  assert.equal(await addProject(store, makeApi(state)), true)
  await flush()
  assert.equal(confirmMessage(), '')
  assert.deepEqual(state.requests, ['/new'])
  assert.equal(state.trusted, false)
  answer(true)
  await flush()
  assert.deepEqual(state.trustCalls, [true])
})

test('declining the main-process confirmation leaves the project untrusted with no toast', async () => {
  const state = untrustedAt('/new')
  state.answer = async (): Promise<boolean> => false
  await addProject(createStore({ projects: [] }), makeApi(state))
  await flush()
  assert.deepEqual(state.requests, ['/new'])
  assert.deepEqual(state.trustCalls, [])
  assert.equal(state.trusted, false)
  assert.doesNotMatch(document.body.textContent, /Could not trust project/)
})

test('does not ask again for a project already in the list', async () => {
  const state = untrustedAt('/known')
  const store = createStore({ projects: [{ id: 'k', path: '/known', name: 'known' }] })
  await addProject(store, makeApi(state))
  await flush()
  assert.equal(confirmMessage(), '')
  assert.deepEqual(state.requests, [])
})

test('does not trust another project when the switch lands after the check', async () => {
  const state = untrustedAt('/new')
  state.switchAfterGet = '/other'
  await addProject(createStore({ projects: [] }), makeApi(state))
  await flush()
  assert.deepEqual(state.requests, ['/new'])
  assert.deepEqual(state.trustCalls, [])
  assert.equal(state.trusted, false)
})
