import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { nativeConfirmationPages } from './native-confirmation-pages.ts'
import { reviewableWorkspaceTrustDetail, workspaceTrustDetail } from './workspace-trust-detail.ts'

describe('native workspace trust detail', () => {
  it('allows three complete pages and refuses a fourth before review', () => {
    const allowed = reviewableWorkspaceTrustDetail(
      '/project',
      { command: 'x'.repeat(2500) },
      [],
      true,
    )
    assert.ok(allowed)
    assert.equal(nativeConfirmationPages(allowed).length, 3)
    assert.equal(
      reviewableWorkspaceTrustDetail('/project', { command: 'x'.repeat(3000) }, [], true),
      null,
    )
  })

  it('discloses account filesystem and network access when no sandbox is active', () => {
    const detail = workspaceTrustDetail('/workspace/project', [], [], false)
    assert.ok(detail.includes("Project configuration can run commands with your account's access."))
    assert.ok(
      detail.includes(
        "Without an active sandbox, project hooks run with your account's filesystem and network access.",
      ),
    )
    assert.ok(!detail.includes('Eligible sandboxed commands'))
    assert.equal(nativeConfirmationPages(detail).length, 1)
  })

  it('retains the sandbox notice, explicit outside hooks and MCP configuration', () => {
    const detail = workspaceTrustDetail(
      '/workspace/project',
      { server: { command: 'mcp-server' } },
      [{ event: 'sessionStart', command: 'project-hook' }],
      true,
    )
    assert.ok(detail.includes('Folder: "/workspace/project"'))
    assert.ok(detail.includes('Eligible sandboxed commands can be approved automatically'))
    assert.ok(detail.includes('Hook outside the sandbox ("sessionStart"): "project-hook"'))
    assert.ok(detail.includes('MCP configuration: {"server":{"command":"mcp-server"}}'))
    assert.ok(!detail.includes('Without an active sandbox'))
  })

  it('keeps project-controlled line and invisible characters visibly escaped in either mode', () => {
    for (const sandboxEnabled of [false, true]) {
      const detail = workspaceTrustDetail(
        '/workspace/line\u2028break',
        { command: 'mcp\u200bserver' },
        [{ event: 'start\u2029event', command: 'echo first\necho second' }],
        sandboxEnabled,
      )
      assert.ok(detail.includes('line\\u2028break'))
      assert.ok(detail.includes('mcp\\u200bserver'))
      assert.ok(detail.includes('start\\u2029event'))
      assert.ok(detail.includes('echo first\\necho second'))
      assert.doesNotMatch(detail, /[\u200b\u2028\u2029]/u)
    }
  })
})
