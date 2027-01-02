import { createHash } from 'node:crypto'
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join } from 'node:path'

const monaco = ['monaco-bundle.css', 'monaco-bundle.js']
const mermaid = ['mermaid-frame.html', 'mermaid-frame.js']
type Assets = Map<string, Buffer>

function readRegular(path: string): Buffer {
  if (!lstatSync(path).isFile()) throw new Error(`Not a regular asset: ${path}`)
  return readFileSync(path)
}

function readAssets(root: string, names: readonly string[]): Assets {
  return new Map([...names].sort().map((name) => [name, readRegular(join(root, name))]))
}

function key(assets: Assets): string {
  const hash = createHash('sha256')
  for (const [name, bytes] of assets) {
    hash.update(`${name}\0${String(bytes.length)}\0`).update(bytes)
  }
  return hash.digest('hex')
}

function ensureDirectory(path: string): void {
  if (!existsSync(path)) mkdirSync(path, { recursive: true })
  if (!lstatSync(path).isDirectory()) throw new Error(`Not an asset directory: ${path}`)
}

function store(root: string, assets: Assets): void {
  if (existsSync(root)) {
    ensureDirectory(root)
    const actual = readdirSync(root).sort()
    const names = [...assets.keys()]
    if (
      actual.length !== names.length ||
      !actual.every((name, index) => name === names[index]) ||
      names.some((name) => !assets.get(name)?.equals(readRegular(join(root, name))))
    ) {
      throw new Error(`Shared asset mismatch: ${root}`)
    }
    return
  }
  ensureDirectory(root)
  for (const [name, bytes] of assets) writeFileSync(join(root, name), bytes, { flag: 'wx' })
}

function cssDependencies(css: string): string[] {
  const fonts = new Set<string>()
  // esbuild emits url(…) for the data URIs and the one generated codicon file.
  // Refuse unfamiliar local dependencies instead of moving CSS that needs them.
  if (/@import\b/i.test(css)) throw new Error('Cannot share Monaco CSS with @import')
  for (const match of css.matchAll(/url\(\s*("[^"]*"|'[^']*'|[^)]*)\s*\)/gi)) {
    const value = match[1]?.trim().replace(/^['"]|['"]$/g, '') ?? ''
    if (value.startsWith('data:')) continue
    if (!/^\.\/codicon-[a-z0-9]+\.ttf$/i.test(value)) {
      throw new Error(`Unexpected Monaco CSS URL: ${value.slice(0, 120)}`)
    }
    fonts.add(value.slice(2))
  }
  return [...fonts]
}

function prepare(demo: string, staged: string): void {
  const index = join(demo, 'index.html')
  const html = readRegular(index).toString('utf8')
  if (
    (html.match(/<\/head>/g)?.length ?? 0) !== 1 ||
    html.includes('copse-demo-monaco-assets') ||
    html.includes('copse-demo-mermaid-assets')
  ) {
    throw new Error('Unexpected demo HTML; refusing to rewrite asset links')
  }
  const css = readRegular(join(demo, 'monaco-bundle.css')).toString('utf8')
  const bundles = [
    ['monaco', readAssets(demo, [...monaco, ...cssDependencies(css)])],
    ['mermaid', readAssets(demo, mermaid)],
  ] as const
  if (existsSync(staged)) throw new Error(`Asset staging directory already exists: ${staged}`)
  const meta = bundles.map(([kind, assets]) => {
    const fingerprint = key(assets)
    store(join(staged, kind, fingerprint), assets)
    return `    <meta name="copse-demo-${kind}-assets" content="../vendor/demo-assets/${kind}/${fingerprint}/" />`
  })
  writeFileSync(
    index,
    html.replace('</head>', () => `${meta.join('\n')}\n  </head>`),
  )
  // The codicon font may also be referenced by other stylesheets. Leave any
  // local font in place, alongside the shared copy used by the relocated CSS.
  for (const name of [...monaco, ...mermaid]) rmSync(join(demo, name))
}

function install(staged: string, vendor: string): void {
  ensureDirectory(dirname(vendor))

  for (const kind of ['monaco', 'mermaid']) {
    const group = join(staged, kind)
    const entries = readdirSync(group)
    const fingerprint = entries[0]
    if (entries.length !== 1 || fingerprint === undefined || !/^[a-f0-9]{64}$/.test(fingerprint)) {
      throw new Error(`Unexpected staged asset group: ${kind}`)
    }
    const root = join(group, fingerprint)
    if (!lstatSync(root).isDirectory()) throw new Error(`Not a staged asset directory: ${root}`)
    const assets = readAssets(root, readdirSync(root))
    if (key(assets) !== fingerprint) throw new Error(`Staged asset mismatch: ${root}`)
    // Check each existing intermediate directory before writing below it.
    ensureDirectory(vendor)
    ensureDirectory(join(vendor, kind))
    store(join(vendor, kind, fingerprint), assets)
  }
}

const [command, source, target] = process.argv.slice(2)
if (
  source === undefined ||
  target === undefined ||
  (command !== 'prepare' && command !== 'install')
) {
  throw new Error('Usage: share-demo-assets.mts <prepare|install> <source> <target>')
}
if (command === 'prepare') prepare(source, target)
else install(source, target)
