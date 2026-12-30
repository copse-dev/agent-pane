/**
 * The guide starts with the reviewed Markdown in docs/user. Marketing pages
 * still start with site/*.html. Both join the same Pages tree and llms.txt.
 */
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { JSDOM } from 'jsdom'
import { marked } from 'marked'

// Pick and order the pages explicitly. No plans or contributor notes become guide pages.
const sections = [
  {
    title: 'Start here',
    files: ['README', 'install', 'quickstart', 'connect-a-model', 'project-instructions'],
  },
  { title: 'Staying in control', files: ['approvals', 'auto-approval', 'project-sandbox'] },
  { title: 'Help', files: ['troubleshooting'] },
]

function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
}

function htmlName(name: string): string {
  return name === 'README' ? 'index.html' : `${name}.html`
}

interface Page {
  name: string
  file: string
  section: string
  title: string
  label: string
  description: string
  article: string
  headings: string[]
  text: string
}

async function readPage(name: string, section: string): Promise<Page> {
  const source = (await readFile(join('docs/user', `${name}.md`), 'utf8')).replaceAll('\r\n', '\n')
  const header = /^---\ntitle: (.+)\ndescription: (.+)\n---\n/.exec(source)
  if (!header?.[1] || !header[2])
    throw new Error(`docs/user/${name}.md needs a title and description`)
  // Keep links to the repository useful in both the Markdown and HTML versions.
  const text = source
    .slice(header[0].length)
    .trimStart()
    .replace(
      /\]\((\.\.\/[^)]+)\)/g,
      (_, path: string) =>
        `](${new URL(path, 'https://github.com/copse-dev/agent-pane/blob/main/docs/user/').href})`,
    )
  const { window } = new JSDOM(
    marked.parse(text, {
      async: false,
      walkTokens(token) {
        if (token.type === 'html') throw new Error(`Unexpected raw HTML in ${name}.md`)
      },
    }),
  )
  const { document } = window
  for (const a of document.querySelectorAll('a[href]')) {
    const href = a.getAttribute('href') ?? ''
    if (/^(?:https:|mailto:|#)/.test(href)) continue
    const target = /^([a-zA-Z0-9-]+)\.md(#.*)?$/.exec(href)
    const localName = target?.[1]
    if (!localName || !sections.some((group) => group.files.includes(localName))) {
      throw new Error(`Unknown link in ${name}.md: ${href}`)
    }
    a.setAttribute('href', htmlName(localName) + (target[2] ?? ''))
  }

  const headings: string[] = []
  for (const h of document.querySelectorAll('h2, h3')) {
    const title = h.textContent.trim()
    const id = title
      .toLowerCase()
      .replace(/[^\p{L}\p{N}\s-]/gu, '')
      .replace(/\s+/g, '-')
    if (!id || document.getElementById(id))
      throw new Error(`Ambiguous heading in ${name}.md: ${title}`)
    h.id = id
    if (h.tagName === 'H2') headings.push(`<a href="#${id}">${escapeHtml(title)}</a>`)
  }
  const heading = document.querySelector('h1')
  if (!heading) throw new Error(`Missing heading in ${name}.md`)
  const title = heading.textContent
  heading.remove()
  const article = document.body.innerHTML
  window.close()
  return {
    name,
    file: htmlName(name),
    section,
    title,
    label: header[1],
    description: header[2],
    article,
    headings,
    text,
  }
}

function renderPage(page: Page, pages: Page[], preview: boolean): string {
  const nav = sections
    .map(({ title }) => {
      const links = pages
        .filter((p) => p.section === title)
        .map(
          (p) =>
            `<a href="${p.file}"${p === page ? ' aria-current="page"' : ''}>${p.name === 'README' ? 'Overview' : escapeHtml(p.label)}</a>`,
        )
      return `<div><strong>${title}</strong>${links.join('')}</div>`
    })
    .join('')
  const next = pages[pages.indexOf(page) + 1] ?? pages[0]
  if (!next) throw new Error('The guide must include an overview')
  const description = escapeHtml(page.description)
  const title = escapeHtml(page.title)
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${title} · Copse</title>
  <meta name="description" content="${description}">
  ${preview ? '<meta name="robots" content="noindex, nofollow">' : `<link rel="alternate" type="text/markdown" href="${page.name}.md">`}
  <link rel="icon" href="../favicon.ico">
  <link rel="stylesheet" href="../guide.css">
</head>
<body>
  <a class="skip" href="#guide">Skip to the article</a>
  <header><div>
    <a href="../index.html" aria-label="Copse home"><img src="../brand-wordmark.svg" width="78" height="25" alt=""></a>
    <a class="guide-name" href="index.html">User guide</a>
    <a class="help" href="troubleshooting.html">Help</a>
  </div></header>
  <div class="layout${page.name === 'README' ? ' overview' : ''}">
    <nav aria-label="User guide">
      <details><summary>All guides</summary>${nav}</details>
      <div class="shelf">${nav}</div>
    </nav>
    <main id="guide" tabindex="-1">
      <p class="eyebrow">${page.section}</p>
      <h1>${title}</h1>
      <p class="intro">${description}</p>
      <article>${page.article}</article>
      <a class="next" href="${next.file}"><span>${next === pages[0] ? 'Back to' : 'Next'}</span> ${escapeHtml(next.label)} <span aria-hidden="true">→</span></a>
    </main>
    <aside aria-label="On this page"><strong>On this page</strong>${page.headings.join('')}</aside>
  </div>
</body>
</html>
`
}

/** Write the guide and return the section to append to the production Markdown index. */
export async function buildUserGuide(site: string, preview: boolean): Promise<string> {
  const pages = await Promise.all(
    sections.flatMap((group) => group.files.map((name) => readPage(name, group.title))),
  )
  const root = join(site, 'docs')
  await mkdir(root, { recursive: true })
  const index = ['', '## User guide', '']
  for (const page of pages) {
    await writeFile(join(root, page.file), renderPage(page, pages, preview))
    if (preview) continue
    await writeFile(join(root, `${page.name}.md`), page.text)
    index.push(`- [${page.label}](https://copse.dev/docs/${page.name}.md): ${page.description}`)
  }
  return index.join('\n') + '\n'
}
