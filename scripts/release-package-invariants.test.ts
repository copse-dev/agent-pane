import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { describe, it } from 'node:test'
import { resolve } from 'node:path'
import { MAIN_EXTERNALS } from './main-externals.mts'

function record(value: unknown, name: string): Record<string, unknown> {
  assert.ok(typeof value === 'object' && value !== null && !Array.isArray(value), `${name} object`)
  return Object.fromEntries(Object.entries(value))
}

function dependencyNames(packageJson: Record<string, unknown>, field: string): string[] {
  return Object.keys(record(packageJson[field], `package.json ${field}`)).sort()
}

interface PlistCodec {
  parse(xml: string): unknown
  build(data: unknown): string
}

function isPlistCodec(value: unknown): value is PlistCodec {
  return (
    typeof value === 'object' &&
    value !== null &&
    'parse' in value &&
    typeof value.parse === 'function' &&
    'build' in value &&
    typeof value.build === 'function'
  )
}

describe('release package invariants', () => {
  const parsed: unknown = JSON.parse(readFileSync(resolve('package.json'), 'utf8'))
  const packageJson = record(parsed, 'package.json')

  it('round-trips Copse entitlements with the plist module each macOS packager loads', () => {
    // Resolve from the actual consumers. A top-level import could test another
    // copy or hide a broken CommonJS import until the macOS release job.
    const builder = createRequire(createRequire(import.meta.url).resolve('electron-builder'))
    const app = createRequire(builder.resolve('app-builder-lib'))
    const xml = readFileSync(resolve('build/entitlements.mac.plist'), 'utf8')
    for (const consumer of ['app-builder-lib', '@electron/universal', '@electron/osx-sign']) {
      const from = consumer === 'app-builder-lib' ? app : createRequire(app.resolve(consumer))
      const plist: unknown = from('plist')
      assert.ok(isPlistCodec(plist), `${consumer} needs named build and parse exports`)
      const data = plist.parse(xml)
      assert.equal(record(data, consumer)['com.apple.security.cs.allow-jit'], true)
      assert.deepEqual(plist.parse(plist.build(data)), data, consumer)
      // osx-sign also uses a transpiled default import for provisioning profiles.
      if (consumer === '@electron/osx-sign') {
        const profile =
          '__esModule' in plist && plist.__esModule ? record(plist, consumer)['default'] : plist
        assert.ok(isPlistCodec(profile))
        assert.deepEqual(profile.parse(xml), data)
      }
    }
  })

  it('ships only main-process externals as ordinary production dependencies', () => {
    const expected = MAIN_EXTERNALS.filter((name) => name !== 'electron').sort()
    assert.deepEqual(dependencyNames(packageJson, 'dependencies'), expected)
  })

  it('keeps the optional runtime surface small and architecture-explicit', () => {
    assert.deepEqual(dependencyNames(packageJson, 'optionalDependencies'), [
      '@napi-rs/keyring-darwin-arm64',
      '@napi-rs/keyring-darwin-x64',
      '@nationaldesignstudio/rampart',
    ])
    assert.ok(
      !dependencyNames(packageJson, 'optionalDependencies').includes('@huggingface/transformers'),
      'the default-off contextual PII model must not inflate every base install',
    )
  })

  it('does not put release source maps into the application archive', () => {
    const build = record(packageJson['build'], 'package.json build')
    const files = build['files']
    assert.ok(Array.isArray(files))
    assert.ok(files.includes('!**/*.map'))
  })

  it('embeds the public binary repository as the anonymous update feed', () => {
    const build = record(packageJson['build'], 'package.json build')
    const publish = build['publish']
    assert.ok(Array.isArray(publish))
    assert.deepEqual(publish, [
      {
        provider: 'github',
        owner: 'copse-dev',
        repo: 'copse-releases',
      },
    ])
  })

  it('uses the generated Copse icon for both the app and mounted DMG', () => {
    const build = record(packageJson['build'], 'package.json build')
    const mac = record(build['mac'], 'package.json build.mac')
    const dmg = record(build['dmg'], 'package.json build.dmg')
    assert.equal(mac['icon'], 'assets/icons/app.icns')
    assert.equal(dmg['icon'], mac['icon'])

    const scripts = record(packageJson['scripts'], 'package.json scripts')
    assert.match(String(scripts['dist:mac']), /pnpm run generate:icon/)
    assert.match(String(scripts['release:dry']), /pnpm run generate:icon/)

    const workflow = readFileSync(resolve('.github/workflows/release-mac.yml'), 'utf8')
    assert.match(workflow, /pnpm run generate:icon/)
    assert.match(workflow, /\.VolumeIcon\.icns/)
    assert.match(workflow, /custom-volume-icon flag/)

    const generator = readFileSync(resolve('scripts/generate-icon.mts'), 'utf8')
    assert.match(generator, /SRGB_PNG_CHUNK/)
    assert.doesNotMatch(generator, /iconutil failed/)
  })

  it('centers the drag targets and arrow in the DMG content area', () => {
    const build = record(packageJson['build'], 'package.json build')
    const dmg = record(build['dmg'], 'package.json build.dmg')
    assert.equal(dmg['background'], 'build/dmg-background.png')
    assert.deepEqual(dmg['contents'], [
      { x: 130, y: 140, type: 'file' },
      { x: 410, y: 140, type: 'link', path: '/Applications' },
    ])
  })

  it('ships the Mermaid bootstrap only inlined in its hash-pinned frame', () => {
    const build = record(packageJson['build'], 'package.json build')
    const files = build['files']
    assert.ok(Array.isArray(files))
    assert.ok(files.includes('!dist/renderer/mermaid-frame.js'))
  })

  it('keeps only the English Chromium locales the English-only UI uses', () => {
    const build = record(packageJson['build'], 'package.json build')
    const mac = record(build['mac'], 'package.json build.mac')
    assert.deepEqual(mac['electronLanguages'], ['en'])
  })

  it('prunes Windows and Linux native payloads from the macOS app before signing', () => {
    const afterPack = readFileSync(resolve('scripts/after-pack.cjs'), 'utf8')
    assert.match(afterPack, /pruneForeignMacosPayloads\(join\(resources, 'node_modules'\)/)
  })

  it('removes the unused native keyring architecture before signing', () => {
    const afterPack = readFileSync(resolve('scripts/after-pack.cjs'), 'utf8')
    assert.match(afterPack, /unusedKeyringPackageArch/)
    assert.match(afterPack, /rmSync\([\s\S]*keyring-darwin-/)
  })

  it('repairs xcodebuildmcp framework bundles before signing', () => {
    const afterPack = readFileSync(resolve('scripts/after-pack.cjs'), 'utf8')
    assert.match(afterPack, /repairVersionedMacosFrameworks/)
    assert.match(afterPack, /xcodebuildmcp[\s\S]*Frameworks/)
  })
})
