import '../../../tests/setup-dom.ts'
import { afterEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { createStore } from '@shared/store/store.ts'
import {
  addMessage,
  addToolCall,
  createThread,
  updateToolCall,
} from '@shared/store/thread-helpers.ts'
import type { ToolCall } from '@shared/types'
import { createFakeApi } from '../fake-api.test-support.ts'
import { mountConversation } from './conversation.ts'

const denial = 'This action was rejected due to unacceptable risk.'
const ordinaryError = 'ENOENT: fixture file does not exist'
const unmounts: (() => void)[] = []

function failedCall(id: string, result = denial): ToolCall {
  return { id, name: 'read_file', args: { path: `${id}.txt` }, status: 'error', result }
}

function mount(calls: ToolCall[]): {
  host: HTMLElement
  store: ReturnType<typeof createStore>
  messageId: string
} {
  const store = createStore()
  const threadId = createThread(store)
  const messageId = addMessage(store, threadId, 'assistant', '')
  for (const call of calls) addToolCall(store, messageId, call)
  const host = document.createElement('div')
  document.body.append(host)
  unmounts.push(mountConversation(host, store, createFakeApi()))
  return { host, store, messageId }
}

function details(host: HTMLElement, selector: string): HTMLDetailsElement {
  const card = host.querySelector<HTMLDetailsElement>(selector)
  assert.ok(card, selector)
  return card
}

function toggle(card: HTMLDetailsElement): void {
  const summary = card.querySelector<HTMLElement>(':scope > summary')
  assert.ok(summary)
  summary.click()
}

afterEach(() => {
  for (const unmount of unmounts.splice(0)) unmount()
  document.body.replaceChildren()
})

describe('policy denials in the real conversation renderer', () => {
  it('keeps a denied pair grouped, in error, and compact until explicitly expanded', () => {
    const { host, store, messageId } = mount([
      failedCall('denied-a', JSON.stringify({ result: null, error: { message: denial } })),
      failedCall('denied-b', 'Status: Denied\nThis fixture action is outside the allowed scope.'),
    ])
    const group = details(host, '.tool-card-group')
    assert.equal(host.querySelectorAll('.tool-card-group').length, 1)
    assert.equal(group.dataset['status'], 'error')
    assert.equal(group.querySelectorAll('.tool-group-item').length, 2)
    assert.equal(group.open, false, 'a denial-only group must stay compact')
    assert.equal(group.querySelector('.tool-result'), null)

    toggle(group)
    assert.equal(group.open, true)
    const entry = details(group, '[data-tool-id="denied-a"]')
    assert.equal(entry.open, false)
    toggle(entry)
    assert.equal(entry.open, true)
    assert.ok(entry.querySelector('.tool-result')?.textContent.includes(denial))
    assert.ok(entry.querySelector('.tool-args'))

    updateToolCall(store, messageId, 'denied-b', { result: `${denial}\nStill denied.` })
    assert.equal(
      details(host, '.tool-card-group').open,
      true,
      'manual group expansion survives refresh',
    )
    assert.equal(details(host, '[data-tool-id="denied-a"]').open, true)
    assert.equal(details(host, '[data-tool-id="denied-b"]').open, false)
  })

  it('automatically opens a mixed error group and its ordinary error, keeping the denial compact', () => {
    const { host } = mount([failedCall('denied'), failedCall('ordinary', ordinaryError)])
    const group = details(host, '.tool-card-group')
    assert.equal(group.open, true)
    assert.equal(group.dataset['status'], 'error')
    assert.equal(details(group, '[data-tool-id="denied"]').open, false)
    const ordinary = details(group, '[data-tool-id="ordinary"]')
    assert.equal(ordinary.open, true)
    assert.ok(ordinary.querySelector('.tool-result')?.textContent.includes(ordinaryError))
  })

  it('preserves success/denial separation without relabeling the denial as successful', () => {
    const { host } = mount([
      { ...failedCall('success'), status: 'done', result: 'fixture contents' },
      failedCall('denied'),
    ])
    assert.equal(host.querySelector('.tool-card-group'), null)
    const rollup = details(host, '.tool-card-rollup')
    assert.equal(rollup.open, false)
    assert.equal(details(rollup, '[data-tool-id="success"]').dataset['status'], 'done')
    const denied = details(host, '[data-tool-id="denied"]')
    assert.equal(rollup.contains(denied), false)
    assert.equal(denied.dataset['status'], 'error')
    assert.equal(denied.open, false)
  })

  it('opens a formerly compact group when one result becomes an ordinary error', () => {
    const { host, store, messageId } = mount([failedCall('denied'), failedCall('changes')])
    assert.equal(details(host, '.tool-card-group').open, false)
    updateToolCall(store, messageId, 'changes', { result: ordinaryError })
    assert.equal(details(host, '.tool-card-group').open, true)
    assert.equal(details(host, '[data-tool-id="changes"]').open, true)
    assert.equal(details(host, '[data-tool-id="denied"]').open, false)
  })

  it('respects an explicit close when a denial later becomes an ordinary error', () => {
    const { host, store, messageId } = mount([failedCall('denied'), failedCall('changes')])
    const group = details(host, '.tool-card-group')
    if (!group.open) toggle(group)
    toggle(group)
    assert.equal(group.open, false)
    updateToolCall(store, messageId, 'changes', { result: ordinaryError })
    assert.equal(details(host, '.tool-card-group').open, false)
  })
})
