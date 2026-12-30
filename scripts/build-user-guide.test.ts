import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { JSDOM } from 'jsdom'
import { buildUserGuide } from './build-user-guide.mts'

describe('Copse user guide', () => {
  it('publishes the manual, preserves Markdown and resolves every local page and section', async (t) => {
    const root = mkdtempSync(join(tmpdir(), 'copse-user-guide-'))
    t.after(() => {
      rmSync(root, { recursive: true, force: true })
    })
    const index = await buildUserGuide(root, false)
    const dir = join(root, 'docs')
    const read = (name: string): string => readFileSync(join(dir, name), 'utf8')
    const sources = readdirSync('docs/user')
      .filter((name) => name.endsWith('.md'))
      .sort()
    const files = readdirSync(dir).sort()
    assert.deepEqual(
      files.filter((name) => name.endsWith('.md')),
      sources,
    )
    const pages = files.filter((name) => name.endsWith('.html'))
    assert.equal(pages.length, sources.length)
    assert.ok(pages.includes('index.html'))
    for (const file of pages) {
      const doc = new JSDOM(read(file)).window.document
      assert.equal(doc.querySelectorAll('h1').length, 1, file)
      assert.ok(doc.querySelector('h1')?.textContent.trim())
      assert.equal(doc.querySelector('main script, meta[name="robots"]'), null)
      assert.ok(doc.querySelector('meta[name="description"]')?.getAttribute('content'))
      const md = doc.querySelector('link[type="text/markdown"]')?.getAttribute('href')
      assert.ok(md && sources.includes(md), file)
      assert.ok(index.includes(`https://copse.dev/docs/${md}`))
      assert.ok(read(md).includes(doc.querySelector('h1')?.textContent ?? '# missing title'))
      assert.doesNotMatch(read(md), /\]\(\.\.\/|\/plans\//)
      assert.equal(
        doc.querySelector('nav[aria-label="User guide"] [aria-current]')?.getAttribute('href'),
        file,
      )
      const ids = [...doc.querySelectorAll('[id]')].map((el) => el.id)
      assert.equal(new Set(ids).size, ids.length)
      for (const anchor of doc.querySelectorAll('a[href]')) {
        const link = anchor.getAttribute('href') ?? ''
        if (/^https:|^mailto:|^\.\.\/index\.html$/.test(link)) continue
        const [target, hash] = link.split('#')
        if (target) assert.ok(pages.includes(target), `${file} → ${link}`)
        if (hash) {
          const other = target ? new JSDOM(read(target)).window.document : doc
          assert.ok(other.getElementById(hash), `${file} → ${link}`)
        }
      }
    }
    assert.match(read('connect-a-model.html'), /Re-scan/)
    assert.match(read('connect-a-model.html'), /also imports new API keys/)
    assert.doesNotMatch(read('troubleshooting.html'), /Settings → Providers/)
    assert.match(read('quickstart.html'), /href="connect-a-model.html"/)
    assert.match(
      read('troubleshooting.html'),
      /github\.com\/copse-dev\/agent-pane\/blob\/main\/SUPPORT\.md/,
    )
  })

  it('keeps every page in a marketing preview out of search results', async (t) => {
    const root = mkdtempSync(join(tmpdir(), 'copse-preview-guide-'))
    t.after(() => {
      rmSync(root, { recursive: true, force: true })
    })
    await buildUserGuide(root, true)
    const dir = join(root, 'docs')
    for (const file of readdirSync(dir)) {
      assert.ok(file.endsWith('.html'), 'only the main site needs Markdown copies')
      const doc = new JSDOM(readFileSync(join(dir, file), 'utf8')).window.document
      assert.match(
        doc.querySelector('meta[name="robots"]')?.getAttribute('content') ?? '',
        /noindex/,
      )
      assert.equal(doc.querySelector('link[type="text/markdown"]'), null)
    }
  })
})
