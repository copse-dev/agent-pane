import { $, $$, browser, expect } from '@wdio/globals'
import { build } from 'esbuild'
import { writeFile } from 'node:fs/promises'
import { saveElementScreenshot } from '../e2e/helpers/screenshot.ts'

/** Settings → Machines → Copse machines: what a machine may reach, and what it was refused. */
describe('Copse machine destinations', () => {
  before(async () => {
    await build({
      entryPoints: ['tests/demo/helpers/copse-machines-fixture.ts'],
      outfile: 'dist/demo/copse-machines-fixture.js',
      bundle: true,
      platform: 'browser',
      format: 'iife',
      target: 'es2022',
      tsconfig: 'tsconfig.web.json',
    })
    await writeFile(
      'dist/demo/copse-machines-fixture.html',
      '<!doctype html><html><head><meta charset="UTF-8"><link rel="stylesheet" href="/app.css"><style>#app{padding:24px;width:760px;background:var(--bg-base)}</style></head><body><div id="app"></div><script src="/copse-machines-fixture.js"></script></body></html>',
    )
  })

  it('lists allowed destinations with Remove and refusals with Allow only where a rule helps', async () => {
    await browser.url('/copse-machines-fixture.html')
    const allowed = $('[data-testid="copse-machines"] .copse-machine-allowed')
    await expect(allowed).toHaveText(expect.stringContaining('*.githubusercontent.com:443'))
    await expect($$('.copse-machine-disallow')).toBeElementsArrayOfSize(3)
    await expect($('[aria-label="Stop allowing github.com:443"]')).toBeDisplayed()

    const refused = $('.copse-machine-refused')
    await expect(refused).toBeDisplayed()
    await expect(refused).toHaveText(expect.stringContaining('registry.npmjs.org:443'))
    await expect(refused).toHaveText(expect.stringContaining('private or local address'))
    // Only the allowlist refusal can be allowed; no rule admits a private address.
    await expect($$('.copse-machine-allow')).toBeElementsArrayOfSize(1)
    await saveElementScreenshot(
      '[data-testid="copse-machines"]',
      'settings-copse-machine-egress.png',
    )

    await $('.copse-machine-allow').click()
    await expect(allowed).toHaveText(expect.stringContaining('registry.npmjs.org:443'))
    await expect($$('.copse-machine-allow')).toBeElementsArrayOfSize(0)

    await $('[aria-label="Stop allowing registry.npmjs.org:443"]').click()
    await expect(allowed).not.toHaveText(expect.stringContaining('registry.npmjs.org'))
  })
})
