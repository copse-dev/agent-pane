/**
 * Markdown twins for the marketing site, generated from the pages themselves.
 *
 * copse.dev ships `index.md`, `architecture.md`, and `privacy.md` beside their
 * `.html` originals, plus an `llms.txt` index, so an agent fetching the site
 * gets the copy without the chrome. Everything under `site/*.md` and
 * `site/llms.txt` is a build artifact: the HTML is the only source of truth.
 *
 * The user guide has its own Markdown sources in docs/user. The same command
 * generates its pages under docs/ in the output tree and lists them in llms.txt.
 *
 *   pnpm run site:md              write the twins and guide into site/ for local preview
 *   pnpm run site:md -- --out DIR write them into a built tree instead
 *
 * None of it is committed. `.gitignore` covers `site/*.md` and `site/llms.txt`,
 * and `pages.yml` regenerates them into `_site/` on the way to Pages, so the
 * published twins are always what the published HTML says — there is no second
 * copy in the repo that could be stale, and so nothing to drift-check.
 *
 * What a PR still owes: `sync-site-markdown.test.ts` runs this against the real
 * `site/*.html`, so a page that loses its `<main>`, its `<title>`, or its
 * `<link rel="alternate">` fails on the PR that does it rather than at deploy,
 * where the same mistake would be a broken publish.
 *
 * ── Why this can't drift ─────────────────────────────────────────────────────
 * The conversion reads only markup the pages already have to get right for
 * other reasons, so a new section needs no annotation and no second edit:
 *
 *   `<main id="main-content">`   the content root — header/nav/footer are chrome
 *   `aria-hidden="true"`         decorative; already marked so screen readers skip it
 *   `alt=""` / `alt="…"`         decorative image vs. one whose text is content
 *   `hidden`                     inert; already marked so the a11y tree skips it
 *   `data-site-mode`             the publication-stage switch the CSS reads
 *   headings, lists, tables      structure the page states outright
 *
 * That is the whole contract. Write a section accessibly — which the site is
 * already reviewed for — and its Markdown is correct with no further work. Get
 * it wrong and the failure is visible in both outputs at once, which is the
 * point: there is no second copy of the words to keep in step.
 *
 * The architecture page is the exception that proves it. Its `<main>` is an
 * empty shell; the content is the `views` data literal its inline script draws
 * from. So this reads that literal (statically — no DOM emulation) and renders
 * the same three things the page does: the component picker, the inspector, and
 * the relationship table. Still one source of truth, still the page's own data.
 */

import { isDirectExecution } from './lib/direct-execution.mts'
import { readFile, readdir, writeFile } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { runInNewContext } from 'node:vm'
import { JSDOM } from 'jsdom'
import Turndown from 'turndown'
import { z } from 'zod'
import { formatGenerated } from './lib/generated-file.mts'
import { buildUserGuide } from './build-user-guide.mts'

export const SITE_DIR = 'site'
export const SITE_ORIGIN = 'https://copse.dev'

/** Elements that never carry page copy, whatever the page. */
const NON_CONTENT_TAGS = ['script', 'style', 'noscript', 'template', 'svg', 'iframe', 'canvas']

const turndown = new Turndown({
  headingStyle: 'atx',
  hr: '---',
  bulletListMarker: '-',
  codeBlockStyle: 'fenced',
  fence: '```',
  emDelimiter: '*',
  strongDelimiter: '**',
  linkStyle: 'inlined',
})

export type PageMeta = {
  /** File name inside `site/`, e.g. `index.html`. */
  file: string
  title: string
  description: string
  /** Published URL of the Markdown twin. */
  markdownUrl: string
}

// ── HTML → Markdown ──────────────────────────────────────────────────────────

/** `<title>` and `<meta name="description">`, which every page already sets. */
export function readPageMeta(html: string, file: string): PageMeta {
  const { document } = new JSDOM(html).window
  const title = document.querySelector('title')?.textContent.trim() ?? ''
  const description =
    document.querySelector('meta[name="description"]')?.getAttribute('content')?.trim() ?? ''
  if (title === '') throw new Error(`${file} has no <title>`)
  if (description === '') throw new Error(`${file} has no <meta name="description">`)
  return { file, title, description, markdownUrl: `${SITE_ORIGIN}/${markdownName(file)}` }
}

/** `index.html` → `index.md`. */
export function markdownName(file: string): string {
  return `${basename(file, '.html')}.md`
}

/**
 * Apply the publication-stage switch exactly as the stylesheet does, then drop
 * whatever is left inert. A binary release may be public before the source, so
 * downloads and source links have independent visibility levels.
 */
function applySiteMode(document: Document, root: Element): void {
  const mode = document.documentElement.getAttribute('data-site-mode')
  if (mode === 'coming-soon') {
    for (const el of root.querySelectorAll('.mode-download-live-only, .mode-source-live-only'))
      el.remove()
    for (const el of root.querySelectorAll(
      '.mode-coming-soon-only[hidden], .mode-source-private-only[hidden], .hero-coming-soon[hidden]',
    ))
      el.removeAttribute('hidden')
  } else if (mode === 'downloads-live') {
    for (const el of root.querySelectorAll('.mode-source-live-only')) el.remove()
    for (const el of root.querySelectorAll('.mode-source-private-only[hidden]'))
      el.removeAttribute('hidden')
  }
  // Anything still `hidden` is inert on the published page, in either mode.
  for (const el of root.querySelectorAll('[hidden]')) el.remove()
}

/** Strip everything that is presentation rather than copy. */
function pruneToContent(document: Document, root: Element): void {
  for (const el of root.querySelectorAll(NON_CONTENT_TAGS.join(','))) el.remove()
  for (const el of root.querySelectorAll('[aria-hidden="true"]')) el.remove()
  applySiteMode(document, root)
  // `alt=""` is the author saying "decorative"; honour it rather than guessing.
  for (const img of root.querySelectorAll('img')) {
    if (img.getAttribute('alt')?.trim() === '') img.remove()
  }
  // An image inside a heading contributes its alt text — that IS the heading's
  // accessible name. The hero wordmark is one, and `# ![Copse](…) is an AI …`
  // would be nonsense.
  for (const img of root.querySelectorAll('h1 img, h2 img, h3 img, h4 img, h5 img, h6 img')) {
    img.replaceWith(document.createTextNode(img.getAttribute('alt') ?? ''))
  }
  applyAriaSemantics(document, root)
  rewriteUrls(document, root)
}

/**
 * Honour the semantics ARIA states that the tag names leave out. The provider
 * strip is the case that matters: `role="list"` of `role="listitem"` divs, each
 * naming a provider through `aria-label` because its logo is a decorative
 * image. Read as tags alone it is an empty div; read as ARIA it is the list of
 * everything Copse connects to.
 */
function applyAriaSemantics(document: Document, root: Element): void {
  for (const list of root.querySelectorAll('[role="list"]')) rename(document, list, 'ul')
  for (const item of root.querySelectorAll('[role="listitem"]')) rename(document, item, 'li')
  for (const item of root.querySelectorAll('li')) {
    const label = item.getAttribute('aria-label')?.trim() ?? ''
    if (label !== '' && item.textContent.trim() === '') item.textContent = label
  }
}

/** Re-tag an element in place, keeping its attributes and children. */
function rename(document: Document, el: Element, tagName: string): void {
  const replacement = document.createElement(tagName)
  for (const name of el.getAttributeNames()) {
    replacement.setAttribute(name, el.getAttribute(name) ?? '')
  }
  replacement.append(...el.childNodes)
  el.replaceWith(replacement)
}

/**
 * Point sibling-page links at the Markdown twin, unwrap in-page anchors, and
 * make every surviving link and image absolute.
 *
 * An in-page anchor like `#download` addresses a section of the HTML page that
 * has no counterpart here, so the link text survives and the dangling target
 * doesn't.
 *
 * Absolute because the twins travel. `screenshots/x.png` resolves correctly out
 * of `copse.dev/index.md` only while the reader still knows where the file came
 * from, and the first thing that happens to this content is being copied into a
 * context window — which is exactly what loses that. `llms.txt` and the
 * `canonical:` front-matter field are already absolute for the same reason, so
 * this is the body catching up with them rather than a new convention.
 */
function rewriteUrls(document: Document, root: Element): void {
  for (const anchor of root.querySelectorAll('a[href]')) {
    const href = anchor.getAttribute('href') ?? ''
    if (href.startsWith('#')) {
      anchor.replaceWith(document.createTextNode(anchor.textContent))
      continue
    }
    const [path, fragment] = splitFragment(href)
    const target = path.endsWith('.html') && !path.includes('//') ? markdownName(path) : path
    anchor.setAttribute('href', `${absoluteUrl(target)}${fragment}`)
  }
  for (const img of root.querySelectorAll('img[src]')) {
    img.setAttribute('src', absoluteUrl(img.getAttribute('src') ?? ''))
  }
}

/**
 * A page-relative URL in its published absolute form.
 *
 * Every page is served from the site root — `site/index.html` is `copse.dev/`,
 * `site/screenshots/x.png` is `copse.dev/screenshots/x.png` — so a page-relative
 * path and a root-relative one name the same file. That is what makes this a
 * join rather than real URL resolution, and it stops being true the day a page
 * lives in a subdirectory.
 */
function absoluteUrl(url: string): string {
  // A scheme (`https:`, `mailto:`, `data:`) or a protocol-relative `//host`
  // already names its own origin; only a bare path needs one.
  if (/^[a-z][a-z0-9+.-]*:/i.test(url) || url.startsWith('//')) return url
  return `${SITE_ORIGIN}/${url.replace(/^\/+/, '')}`
}

function splitFragment(href: string): [string, string] {
  const at = href.indexOf('#')
  return at === -1 ? [href, ''] : [href.slice(0, at), href.slice(at)]
}

/** Collapse the blank-line runs turndown leaves behind after pruning. */
function tidy(markdown: string): string {
  return markdown.replace(/\n{3,}/g, '\n\n').trim()
}

/** Convert one page's `<main>` to Markdown. */
export function pageMarkdown(html: string, file: string): string {
  const { document } = new JSDOM(html).window
  const main = document.querySelector('main')
  if (!main) throw new Error(`${file} has no <main> to convert`)
  pruneToContent(document, main)

  const body = tidy(turndown.turndown(main.innerHTML))
  const diagrams = document.querySelector('.arch-map')
    ? `\n\n${architectureMarkdown(html, file)}`
    : ''
  return `${frontMatter(readPageMeta(html, file), file)}\n\n${body}${diagrams}\n`
}

/**
 * No "do not edit by hand" banner. That warning was addressed to someone
 * editing the file in the repo, and since the twins are generated at deploy and
 * never committed there is no such reader — while every agent that fetches the
 * page got two lines of repo housekeeping at the top of content whose whole
 * point is the copy without the chrome. `generated_from` already states the
 * same fact, in a line a machine can read.
 */
function frontMatter(meta: PageMeta, file: string): string {
  const canonical = file === 'index.html' ? `${SITE_ORIGIN}/` : `${SITE_ORIGIN}/${file}`
  return [
    '---',
    `title: ${yamlString(meta.title)}`,
    `description: ${yamlString(meta.description)}`,
    `canonical: ${canonical}`,
    `generated_from: ${SITE_DIR}/${file}`,
    '---',
  ].join('\n')
}

/** Single-quoted YAML scalar: the one escape is a doubled quote. */
function yamlString(value: string): string {
  return `'${value.replaceAll("'", "''")}'`
}

// ── The architecture page's data model ───────────────────────────────────────

const ArchNode = z.object({
  id: z.string(),
  kind: z.string(),
  title: z.string(),
  sub: z.string(),
  summary: z.string(),
  files: z.array(z.string()),
})

const ArchView = z.object({
  id: z.string(),
  label: z.string(),
  initialNodeId: z.string().optional(),
  lanes: z.array(z.object({ label: z.string() })),
  nodes: z.array(ArchNode).min(1),
  // [from, to, label] plus an optional `external` flag the diagram styles with.
  edges: z.array(z.tuple([z.string(), z.string(), z.string()]).rest(z.boolean())),
})

const ArchViews = z.array(ArchView).min(1)
const ArchKinds = z.record(z.string(), z.object({ label: z.string() }))

export type ArchView = z.infer<typeof ArchView>
export type ArchKinds = z.infer<typeof ArchKinds>

/**
 * Pull a top-level `const <name> = <literal>` out of source text and evaluate
 * the literal alone, in a context with no globals at all.
 *
 * Running the page under a DOM shim was the alternative and it is the more
 * fragile one: the diagram calls SVG layout APIs (`getComputedTextLength`) that
 * no headless DOM implements, so the render would throw halfway and this would
 * silently emit less. A literal either parses or it doesn't.
 */
export function extractLiteral(source: string, name: string): unknown {
  const declaration = `const ${name} = `
  const start = source.indexOf(declaration)
  if (start === -1) throw new Error(`no \`${declaration.trim()}\` declaration found`)
  const from = start + declaration.length
  const literal = source.slice(from, from + balancedLength(source, from, name))
  // Serialize inside the sandbox so nothing from that realm escapes into this
  // one — the caller gets ordinary JSON values, and anything that isn't data
  // (a function, a reference) drops out here and fails the schema below.
  const json: unknown = runInNewContext(`JSON.stringify(${literal})`, undefined, {
    timeout: 5_000,
  })
  if (typeof json !== 'string') throw new Error(`\`${name}\` is not serializable data`)
  return JSON.parse(json)
}

/** Length of the bracketed literal starting at `from`, skipping strings. */
function balancedLength(source: string, from: number, name: string): number {
  const open = source[from]
  if (open !== '[' && open !== '{') {
    throw new Error(`\`${name}\` is not an array or object literal`)
  }
  const close = open === '[' ? ']' : '}'
  let depth = 0
  let quote = ''
  for (let i = from; i < source.length; i++) {
    const char = source[i]
    if (quote !== '') {
      if (char === '\\') i++
      else if (char === quote) quote = ''
      continue
    }
    if (char === "'" || char === '"' || char === '`') quote = char
    else if (char === open) depth++
    else if (char === close && --depth === 0) return i - from + 1
  }
  throw new Error(`\`${name}\` literal is unterminated`)
}

/** The inline script that holds the diagram data. */
function architectureScript(document: Document, file: string): string {
  for (const script of document.querySelectorAll('script:not([src])')) {
    const source = script.textContent
    if (source.includes('const views = ')) return source
  }
  throw new Error(
    `${file} renders a diagram (.arch-map) but no inline script declares \`const views\`; ` +
      `sync-site-markdown reads that literal for the Markdown twin`,
  )
}

/** Render the diagram data the way the page renders it: picker, inspector, flow. */
export function architectureMarkdown(html: string, file: string): string {
  const { document } = new JSDOM(html).window
  const source = architectureScript(document, file)
  const views = ArchViews.parse(extractLiteral(source, 'views'))
  const kinds = ArchKinds.parse(extractLiteral(source, 'kinds'))
  return views.map((view) => renderView(view, kinds)).join('\n\n')
}

function renderView(view: ArchView, kinds: ArchKinds): string {
  const lanes = view.lanes.map((lane) => lane.label).join(' · ')
  const sections = [`## ${view.label}`]
  if (lanes !== '') sections.push(`Layers: ${lanes}`)
  for (const node of view.nodes) {
    const kind = kinds[node.kind]?.label ?? node.kind
    sections.push(
      `### ${node.title} — ${kind}`,
      `*${node.sub}*`,
      node.summary,
      `Source: ${node.files.map((path) => `\`${path}\``).join(', ')}`,
    )
  }
  if (view.edges.length > 0) {
    const titles = new Map(view.nodes.map((node) => [node.id, node.title]))
    const rows = view.edges.map(([from, to, label]) =>
      row([titles.get(from) ?? from, label, titles.get(to) ?? to]),
    )
    sections.push(
      '### Relationships',
      [row(['From', 'Relationship', 'To']), row(['---', '---', '---']), ...rows].join('\n'),
    )
  }
  return sections.join('\n\n')
}

function row(cells: string[]): string {
  return `| ${cells.map((cell) => cell.replaceAll('|', '\\|')).join(' | ')} |`
}

// ── llms.txt ─────────────────────────────────────────────────────────────────

/**
 * The `llms.txt` convention: a single entry point naming every page and where
 * its Markdown lives. Built from the same `<title>`/`<meta description>` pairs
 * the pages already carry, so a new page joins it by existing.
 */
export function llmsTxt(pages: PageMeta[]): string {
  const home = pages.find((page) => page.file === 'index.html')
  if (!home) throw new Error('site/index.html is missing')
  const lines = ['# Copse', '', `> ${home.description}`, '', '## Pages', '']
  // Home first — a reader following this index wants the front door, not
  // whichever page happens to sort first.
  for (const page of [home, ...pages.filter((page) => page !== home)]) {
    lines.push(`- [${page.title}](${page.markdownUrl}): ${page.description}`)
  }
  return `${lines.join('\n')}\n`
}

// ── Generation ───────────────────────────────────────────────────────────────

export type GeneratedFile = { path: string; content: string }

/**
 * Every page's twin plus the index, rendered but not yet written.
 *
 * `outDir` defaults to `siteDir` — the local-preview case, where the twins sit
 * beside the pages they came from and a static server over `site/` serves the
 * real thing. The deploy passes the assembled tree instead, so the pages are
 * still read from the repo and the output lands where Pages will publish it.
 */
export async function renderSite(siteDir = SITE_DIR, outDir = siteDir): Promise<GeneratedFile[]> {
  const files = (await readdir(siteDir)).filter((name) => name.endsWith('.html')).sort()
  if (files.length === 0) throw new Error(`no HTML pages found in ${siteDir}`)

  const generated: GeneratedFile[] = []
  const metas: PageMeta[] = []
  for (const file of files) {
    const html = await readFile(join(siteDir, file), 'utf8')
    assertMarkdownLink(html, file)
    metas.push(readPageMeta(html, file))
    const path = join(outDir, markdownName(file))
    generated.push({ path, content: await formatGenerated(path, pageMarkdown(html, file)) })
  }
  generated.push({ path: join(outDir, 'llms.txt'), content: llmsTxt(metas) })
  return generated
}

/**
 * A page has to advertise its twin, or nothing can find it. Checking here is
 * what keeps that from being a step someone has to remember: add a page, and
 * the first sync tells you the one line it needs.
 */
function assertMarkdownLink(html: string, file: string): void {
  const expected = `<link rel="alternate" type="text/markdown" href="${markdownName(file)}" />`
  if (!html.includes(`href="${markdownName(file)}"`)) {
    throw new Error(`${SITE_DIR}/${file} must link its Markdown twin in <head>:\n  ${expected}`)
  }
}

/** `--out DIR` or `--out=DIR`; defaults to writing beside the pages. */
export function readOutDir(argv: string[]): string {
  const inline = argv.find((arg) => arg.startsWith('--out='))
  if (inline !== undefined) return required(inline.slice('--out='.length))
  const at = argv.indexOf('--out')
  return at === -1 ? SITE_DIR : required(argv[at + 1] ?? '')
}

function required(dir: string): string {
  if (dir === '' || dir.startsWith('-')) throw new Error('--out needs a directory')
  return dir
}

async function main(): Promise<void> {
  const outDir = readOutDir(process.argv.slice(2))
  const generated = await renderSite(SITE_DIR, outDir)
  const guide = await buildUserGuide(outDir, false)
  for (const { path, content } of generated) {
    await writeFile(path, basename(path) === 'llms.txt' ? content + guide : content, 'utf8')
  }
  console.log(`[sync-site-markdown] wrote ${String(generated.length)} files to ${outDir}/`)
}

const invokedDirectly = isDirectExecution(import.meta.url, 'sync-site-markdown')
if (invokedDirectly) {
  main().catch((err: unknown) => {
    console.error(err instanceof Error ? err.message : String(err))
    process.exit(1)
  })
}
