import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { it } from 'node:test'

it('lists each plan exactly once in the first column of the plan index', () => {
  const directory = new URL('../docs/plans/', import.meta.url)
  const files = readdirSync(directory, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith('.md') && entry.name !== 'README.md')
    .map((entry) => entry.name)
  const index = readFileSync(new URL('README.md', directory), 'utf8')
  // A reference to another plan in the tracking column is not its own row.
  const links = Array.from(
    index.matchAll(/^\|[ \t]*\[[^\]\n]+\]\(([^)\n]+)\)/gm),
    (match) => match[1],
  )
  assert.deepEqual(links.sort(), files.sort())
})
