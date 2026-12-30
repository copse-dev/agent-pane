import { strict as assert } from 'node:assert'
import { describe, it } from 'node:test'
import { DEMO_SCENARIOS, selectDemoScenario } from './scenarios.ts'

describe('browser demo links', () => {
  it('preserves bare links, the existing fallback and each fixture’s original theme', () => {
    const first = selectDemoScenario('')
    assert.equal(first.id, 'landing')
    assert.equal(selectDemoScenario('?scenario=missing'), first)
    assert.equal(selectDemoScenario('?theme=system'), first)
    assert.equal(new Set(DEMO_SCENARIOS.map((item) => item.id)).size, DEMO_SCENARIOS.length)
    for (const item of DEMO_SCENARIOS) {
      assert.equal(
        selectDemoScenario('?' + new URLSearchParams({ scenario: item.id }).toString()),
        item,
      )
    }
  })

  it('previews one theme without changing the next visit or losing fixture settings', () => {
    const original = selectDemoScenario('?scenario=landing')
    assert.equal(original.settings['theme'], 'dark')
    const light = selectDemoScenario('?scenario=landing&theme=light')
    assert.deepEqual(light, { ...original, settings: { ...original.settings, theme: 'light' } })
    assert.equal(selectDemoScenario('?scenario=landing').settings['theme'], 'dark')
    assert.equal(selectDemoScenario('?theme=dark').settings['theme'], 'dark')
  })
})
