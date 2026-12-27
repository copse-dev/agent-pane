import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { it } from 'node:test'
import { resolveDepRoot } from './resolve-dep.mts'

it('WebdriverIO can select, edit and serialize HTML with Cheerio', () => {
  // getHTML imports Cheerio from WebdriverIO in BiDi mode. Our Classic
  // sessions skip that path, so exercise the same ESM dependency here.
  const probe = `
    import { load } from 'cheerio'
    const $ = load('<main><p>First</p><p>Second</p></main>')
    $('main > p:first').remove()
    $('main').append('<span>Last</span>')
    process.stdout.write($('body').html())
  `
  const html = execFileSync(process.execPath, ['--input-type=module', '--eval', probe], {
    cwd: resolveDepRoot('webdriverio'),
    encoding: 'utf8',
  })
  assert.equal(html, '<main><p>Second</p><span>Last</span></main>')
})
