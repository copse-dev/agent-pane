import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, it } from 'node:test'

/** Every `.ts` file under `dir`, tests aside. */
function sources(dir: string): string[] {
  return readdirSync(dir, { recursive: true, encoding: 'utf8' })
    .filter((name) => name.endsWith('.ts') && !name.endsWith('.test.ts') && !name.endsWith('.d.ts'))
    .map((name) => join(dir, name))
}

/** The members of Electron's `name` that main calls, in files that import it from 'electron'. */
function membersMainCalls(name: string): Set<string> {
  const imports = new RegExp(`import\\s*\\{[^}]*\\b${name}\\b[^}]*\\}\\s*from\\s*'electron'`)
  const calls = new RegExp(`\\b${name}\\.(\\w+)\\(`, 'g')
  const members = new Set<string>()
  for (const file of sources('src/main')) {
    const text = readFileSync(file, 'utf8')
    if (!imports.test(text)) continue
    for (const [, member] of text.matchAll(calls)) members.add(member ?? '')
  }
  return members
}

const SHIM = readFileSync('src/sidecar/electron-shim/index.ts', 'utf8')

/** The text from `opening` to the next line that closes a top-level block. */
function block(opening: string): string {
  const start = SHIM.indexOf(opening)
  assert.ok(start >= 0, `the shim has ${opening}`)
  return SHIM.slice(start, SHIM.indexOf('\n}\n', start))
}

/** The members the shim's `shell` object defines. */
function shimShellMembers(): Set<string> {
  return new Set(
    [...block('export const shell = {').matchAll(/^ {2}(\w+):/gm)].map(
      ([, member]) => member ?? '',
    ),
  )
}

/** The methods the shim's `app` defines, its EventEmitter's included. */
function shimAppMembers(): Set<string> {
  const own = [...block('class AppShim').matchAll(/^ {2}(?:async |get )?(\w+)\(/gm)].map(
    ([, member]) => member ?? '',
  )
  return new Set([...own, 'on', 'once', 'off', 'emit', 'removeListener'])
}

describe("the sidecar's electron shim", () => {
  // A member main calls that the shim lacks throws where Electron would not:
  // `shell.beep` missing threw inside every approval prompt, before the prompt
  // was registered, so an answer from the window settled nothing.
  it("defines every member of Electron's shell that main calls", () => {
    const shim = shimShellMembers()
    const missing = [...membersMainCalls('shell')].filter((member) => !shim.has(member))
    assert.deepEqual(missing, [])
    assert.ok(shim.has('beep'))
  })

  // `app.setBadgeCount` missing threw the same way, from the needs-input badge.
  it("defines every method of Electron's app that main calls", () => {
    const shim = shimAppMembers()
    const missing = [...membersMainCalls('app')].filter((member) => !shim.has(member))
    assert.deepEqual(missing, [])
    assert.ok(shim.has('setBadgeCount'))
  })
})
