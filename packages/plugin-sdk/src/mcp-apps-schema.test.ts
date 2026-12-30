import assert from 'node:assert/strict'
import { it } from 'node:test'
import { mcpToolVisibleTo } from './mcp-apps-schema.ts'

it('defaults only omitted visibility and honors explicit audiences without a resource link', () => {
  const audiences = (meta: unknown): boolean[] => [
    mcpToolVisibleTo(meta, 'model'),
    mcpToolVisibleTo(meta, 'app'),
  ]
  for (const meta of [undefined, {}, { ui: { resourceUri: 'ui://sample/view' } }]) {
    assert.deepEqual(audiences(meta), [true, true])
  }
  assert.deepEqual(audiences({ ui: { visibility: ['app'] } }), [false, true])
  assert.deepEqual(audiences({ ui: { visibility: ['model'] } }), [true, false])
  assert.deepEqual(audiences({ ui: { visibility: ['app', 'model'] } }), [true, true])
  for (const visibility of [null, [], 'model', ['app', 1], ['model', 'other']]) {
    assert.deepEqual(audiences({ ui: { visibility } }), [false, false])
  }
  assert.deepEqual(audiences({ ui: null }), [false, false])
})
