import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { it } from 'node:test'
import { load } from 'js-yaml'
import picomatch from 'picomatch'
import { z } from 'zod'

it('runs the browser-tools PR smoke when a directly exercised source module changes', () => {
  const workflow = z
    .object({
      on: z.object({ pull_request: z.object({ paths: z.array(z.string()) }) }),
    })
    .parse(load(readFileSync('.github/workflows/agent-eval-smoke.yml', 'utf8')))
  const validator = readFileSync('scripts/validate-browser-tools.mts', 'utf8')
  // The Electron entry is generated from a template: its direct imports use
  // resolve('src/...') so the spawned process can load the real source.
  const modules = [...validator.matchAll(/resolve\('(src\/[^']+)'\)/g)].flatMap((match) =>
    match[1] ? [match[1]] : [],
  )
  assert.ok(modules.length > 0, 'expected direct source imports in browser-tools validator')
  const included = picomatch(workflow.on.pull_request.paths)
  for (const module of modules) {
    assert.ok(included(module), `${module} is exercised by the smoke but does not trigger it`)
  }
})
