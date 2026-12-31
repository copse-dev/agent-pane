import { isDirectExecution } from './lib/direct-execution.mts'
import { appendFileSync, readdirSync, statSync } from 'node:fs'
import { basename, join, relative, resolve } from 'node:path'

export const MAX_INSTALLER_BYTES = 230 * 1024 * 1024
// Raised from 750 MiB as a stopgap for beta.19; #4674 brings it back.
export const MAX_APP_BYTES = 800 * 1024 * 1024

export interface SizeMeasurement {
  name: string
  bytes: number
  limit: number
}

export interface InstalledFile {
  path: string
  bytes: number
}

/** Count the same regular files as the size gate, without following symlinks. */
export function installedFiles(root: string): InstalledFile[] {
  const files: InstalledFile[] = []
  function visit(dir: string): void {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const child = join(dir, entry.name)
      if (entry.isDirectory()) visit(child)
      else if (entry.isFile())
        files.push({ path: relative(root, child), bytes: statSync(child).size })
    }
  }
  visit(root)
  return files.sort((a, b) => b.bytes - a.bytes || a.path.localeCompare(b.path))
}

function directoryBytes(path: string): number {
  return installedFiles(path).reduce((sum, file) => sum + file.bytes, 0)
}

export function installedSizeReport(files: InstalledFile[]): string {
  const groups = new Map<string, number>()
  for (const file of files) {
    const parts = file.path.split('/')
    const depth = parts[2] === 'app.asar.unpacked' ? 5 : 3
    const group = parts.slice(0, depth).join('/')
    groups.set(group, (groups.get(group) ?? 0) + file.bytes)
  }
  const rows = (entries: InstalledFile[]): string[] =>
    entries.map(
      ({ path, bytes }) =>
        `| ${path} | ${String(bytes)} | ${(bytes / 1024 / 1024).toFixed(2)} MiB |`,
    )
  const header = ['| Path | Bytes | Size |', '| --- | ---: | ---: |']
  return [
    '### Installed payload breakdown',
    ...header,
    ...rows(
      [...groups].map(([path, bytes]) => ({ path, bytes })).sort((a, b) => b.bytes - a.bytes),
    ),
    '',
    '### Largest installed files (top 20)',
    ...header,
    ...rows(files.slice(0, 20)),
    '',
  ].join('\n')
}

export function assertReleaseSizes(measurements: SizeMeasurement[]): void {
  const oversized = measurements.filter((measurement) => measurement.bytes > measurement.limit)
  if (oversized.length > 0) {
    throw new Error(
      `Release size budget exceeded: ${oversized
        .map(
          ({ name, bytes, limit }) =>
            `${name} ${(bytes / 1024 / 1024).toFixed(1)} MiB > ${(limit / 1024 / 1024).toFixed(1)} MiB`,
        )
        .join(', ')}`,
    )
  }
}

function findAppBundles(root: string): string[] {
  const bundles: string[] = []
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const path = join(root, entry.name)
    if (entry.isDirectory() && entry.name.endsWith('.app')) bundles.push(path)
    else if (entry.isDirectory()) bundles.push(...findAppBundles(path))
  }
  return bundles
}

export function measureRelease(root: string, arch: 'arm64' | 'x64'): SizeMeasurement[] {
  const packagePattern = new RegExp(`-${arch}\\.(?:dmg|zip)$`)
  const installers = readdirSync(root)
    .filter((name) => packagePattern.test(name))
    .sort()
    .map((name) => ({ name, bytes: statSync(join(root, name)).size, limit: MAX_INSTALLER_BYTES }))
  const apps = findAppBundles(root).filter((path) => {
    const parent = basename(resolve(path, '..'))
    return parent === `mac-${arch}` || (arch === 'x64' && parent === 'mac')
  })
  if (installers.length !== 2 || apps.length !== 1) {
    throw new Error(
      `Expected two ${arch} installers and one app bundle; found ${String(installers.length)} and ${String(apps.length)}`,
    )
  }
  return [
    ...installers,
    {
      name: `${basename(apps[0] ?? '')} (${arch}, installed)`,
      bytes: directoryBytes(apps[0] ?? ''),
      limit: MAX_APP_BYTES,
    },
  ]
}

function markdown(measurements: SizeMeasurement[]): string {
  return [
    '| Release payload | Size | Budget |',
    '| --- | ---: | ---: |',
    ...measurements.map(
      ({ name, bytes, limit }) =>
        `| ${name} | ${(bytes / 1024 / 1024).toFixed(1)} MiB | ${(limit / 1024 / 1024).toFixed(0)} MiB |`,
    ),
    '',
  ].join('\n')
}

function main(): void {
  const [root = 'release', arch, ...extra] = process.argv.slice(2)
  if ((arch !== 'arm64' && arch !== 'x64') || extra.length > 0) {
    throw new Error(
      'Usage: node scripts/check-macos-release-size.mts [release-directory] <arm64|x64>',
    )
  }
  const measurements = measureRelease(resolve(root), arch)
  const app = findAppBundles(resolve(root)).find((path) => {
    const parent = basename(resolve(path, '..'))
    return parent === `mac-${arch}` || (arch === 'x64' && parent === 'mac')
  })
  if (!app) throw new Error('Expected the measured app bundle')
  const report = `${markdown(measurements)}\n${installedSizeReport(installedFiles(app))}\n`
  process.stdout.write(report)
  const summary = process.env['GITHUB_STEP_SUMMARY']
  if (summary) appendFileSync(summary, `## macOS ${arch} release size\n\n${report}`)
  assertReleaseSizes(measurements)
}

if (isDirectExecution(import.meta.url, 'check-macos-release-size')) {
  try {
    main()
  } catch (error) {
    console.error(error instanceof Error ? error.message : error)
    process.exitCode = 1
  }
}
