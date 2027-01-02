import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { turnCannotRunOn } from '../worker-protocol/worker-capabilities.ts'
import { turnHostCapabilities } from './host-can-run.ts'

describe('what a turn host says it can run', () => {
  const needs = { model: 'acp:codex', pluginRuntimes: false, sandbox: false, browserTools: false }

  it("takes an external agent's turn only as this computer's resident host", () => {
    assert.equal(turnCannotRunOn(turnHostCapabilities({ externalAgents: true }), needs), null)
    assert.match(
      turnCannotRunOn(turnHostCapabilities({ externalAgents: false }), needs) ?? '',
      /external coding agent/,
    )
  })

  it('never takes a ChatGPT sign-in or a remote agent', () => {
    const capabilities = turnHostCapabilities({ externalAgents: true })
    assert.equal(capabilities.models.chatgptPlan, false)
    assert.equal(capabilities.models.remoteAgents, false)
  })
})
