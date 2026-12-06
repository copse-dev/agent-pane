import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  automationSaveStep,
  mcpEnableStep,
  mcpReloadStep,
  mcpSaveStep,
  mobileAccessStep,
  mobilePairingStep,
  providerSaveStep,
  type ConfirmStep,
} from './high-risk-steps.ts'

function kind(step: ConfirmStep): 'window' | 'native' | 'none' {
  if (step === null) return 'none'
  return 'window' in step ? 'window' : 'native'
}

const stdio = { name: 'files', transport: 'stdio' as const, command: 'npx', args: ['srv'] }

describe('high-risk confirmation steps', () => {
  it('asks a changed project MCP reload in the window, anything else natively', () => {
    const project = { root: '/repo', configs: [stdio] }
    assert.equal(kind(mcpReloadStep(project, false)), 'window')
    const approved = mcpReloadStep(project, true)
    assert.equal(kind(approved), 'native')
    assert.match(approved && 'native' in approved ? approved.native.detail : '', /Project: \/repo/)
    assert.equal(kind(mcpReloadStep({ root: '/repo', configs: [] }, false)), 'native')
    assert.equal(kind(mcpReloadStep(null, false)), 'native')
  })

  it('asks nothing to turn an MCP server off, and the window for a stdio one', () => {
    assert.equal(kind(mcpEnableStep('files', false, stdio)), 'none')
    assert.equal(kind(mcpEnableStep('files', true, stdio)), 'window')
    assert.equal(kind(mcpEnableStep('files', true, null)), 'native')
    assert.equal(
      kind(mcpEnableStep('web', true, { name: 'web', transport: 'http', url: 'https://x' })),
      'native',
    )
  })

  it('asks the window to save a stdio server and natively for a plain HTTP one', () => {
    assert.equal(
      kind(mcpSaveStep({ transport: 'stdio', name: 'a', command: 'b', args: [], env: [] })),
      'window',
    )
    assert.equal(
      kind(mcpSaveStep({ transport: 'http', name: 'a', url: 'https://x', headers: [] })),
      'native',
    )
  })

  it('asks the window only when an automation gains a grant', () => {
    const git = { kind: 'mcp-tool' as const, toolName: 'git_status' }
    const reviewed = {
      name: 'nightly',
      cron: '0 3 * * *',
      model: 'm',
      prompt: 'Tidy up',
      permissions: [git],
      maxLiveWorktrees: 1,
    }
    const project = { id: 'p', root: '/repo' }
    assert.equal(kind(automationSaveStep(reviewed, [], project)), 'window')
    const kept = automationSaveStep(reviewed, [git], { id: 'p', root: null })
    assert.equal(kind(kept), 'native')
    const detail = kept && 'native' in kept ? kept.native.detail : ''
    assert.match(detail, /^Project: null/)
    assert.match(detail, /Prompt:\nTidy up$/)
  })

  it('asks the window for a new or changed provider endpoint only', () => {
    const changed = providerSaveStep(
      { slug: 'p', baseUrl: 'https://new' },
      { label: 'P', baseUrl: 'https://old' },
    )
    assert.deepEqual(changed && 'window' in changed ? changed.window.rows : [], [
      { label: 'Provider', value: 'P' },
      { label: 'Endpoint', value: 'https://new', previous: 'https://old' },
    ])
    const added = providerSaveStep({ baseUrl: 'https://new' }, null)
    assert.equal(added && 'window' in added ? added.window.title : '', 'Add a model provider?')
    assert.equal(
      kind(providerSaveStep({ slug: 'p', baseUrl: 'https://old' }, { baseUrl: 'https://old' })),
      'native',
    )
    assert.equal(
      kind(providerSaveStep({ slug: 'p', label: 'Q' }, { baseUrl: 'https://old' })),
      'native',
    )
  })

  it('asks the window for phone control, natively for read, nothing to deny', () => {
    const phone = { label: 'Work phone' }
    const control = mobileAccessStep('id-1', 'control', phone)
    assert.deepEqual(control && 'window' in control ? control.window.rows : [], [
      { label: 'Device', value: 'Work phone (id-1)' },
    ])
    assert.equal(kind(mobileAccessStep('id-1', 'read', phone)), 'native')
    assert.equal(kind(mobileAccessStep('gone', 'control', undefined)), 'none')
    const code = '123456'
    assert.equal(kind(mobilePairingStep('control', code, 'req', true)), 'window')
    const read = mobilePairingStep('read', code, 'req', undefined)
    assert.match(read && 'native' in read ? read.native.detail : '', /Local root acknowledged: no/)
    assert.equal(kind(mobilePairingStep('deny', code, 'req', true)), 'none')
  })
})
