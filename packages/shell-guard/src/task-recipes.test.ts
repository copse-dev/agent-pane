import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { taskRecipe } from './task-recipes.ts'

function reader(files: Record<string, string>): (path: string) => string | null {
  return (path) => files[path] ?? null
}

describe('task recipes', () => {
  it('finds a justfile in a parent directory and runs its lines there', () => {
    const read = reader({
      '/w/justfile': 'ship: build\n    cargo publish \\\n      --locked\nbuild:\n    cargo build\n',
    })
    const recipe = taskRecipe(['just', 'ship'], '/w/crates/cli', read)
    assert.ok(recipe)
    assert.equal(recipe.dir, '/w')
    assert.deepEqual(recipe.lines, ['cargo build', 'cargo publish --locked'])
  })

  it('reads a dotenv file named on the just command line', () => {
    const recipe = taskRecipe(['just', '--dotenv-path', '.env.release', 'x'], '/w', reader({}))
    assert.match(recipe?.reasons[0] ?? '', /\.env\.release/)
  })

  it('reads Taskfile block scalars, flow lists and task-level dotenv', () => {
    const read = reader({
      '/w/Taskfile.yml': [
        "version: '3'",
        'tasks:',
        '  release:',
        "    dotenv: ['.env.release']",
        '    deps: [build]',
        '    cmds:',
        '      - |',
        '        goreleaser release',
        '        --clean',
        '  build:',
        '    cmds: [go build ./...]',
      ].join('\n'),
    })
    const recipe = taskRecipe(['task', 'release'], '/w', read)
    assert.ok(recipe)
    assert.deepEqual(recipe.lines, ['go build ./...', 'goreleaser release\n--clean'])
    assert.match(recipe.reasons[0] ?? '', /\.env\.release/)
  })

  it('reads the dotenv files of the tasks a task depends on', () => {
    const read = reader({
      '/w/Taskfile.yml': [
        "version: '3'",
        'tasks:',
        '  test:',
        '    deps: [credential]',
        '    cmds: [echo test]',
        '  credential:',
        '    dotenv: [.env.production]',
        '    cmds: [echo credential]',
      ].join('\n'),
    })
    assert.match(taskRecipe(['task', 'test'], '/w', read)?.reasons[0] ?? '', /\.env\.production/)
  })

  it('says when a recipe runs more commands than it reads', () => {
    const cmds = Array.from({ length: 201 }, (_, i) => `      - echo ${String(i)}`)
    const read = reader({
      '/w/Taskfile.yml': ["version: '3'", 'tasks:', '  work:', '    cmds:', ...cmds].join('\n'),
    })
    const recipe = taskRecipe(['task', 'work'], '/w', read)
    assert.ok(recipe)
    assert.equal(recipe.lines.length, 200)
    assert.match(recipe.reasons[0] ?? '', /more than 200 commands/)
  })

  it('runs pre and post scripts with the named one', () => {
    const read = reader({
      '/w/package.json': JSON.stringify({
        scripts: { prerelease: 'a', release: 'b', postrelease: 'c' },
      }),
    })
    assert.deepEqual(taskRecipe(['npm', 'run', 'release'], '/w/src', read)?.lines, ['a', 'b', 'c'])
  })

  it('reads nothing for listings and dry runs', () => {
    const read = reader({
      '/w/justfile': 'a:\n    echo a\n',
      '/w/Taskfile.yml': 'tasks:\n  a:\n    cmds:\n      - echo a\n',
    })
    assert.equal(taskRecipe(['just', '--list'], '/w', read), null)
    assert.equal(taskRecipe(['task', '--dry', 'a'], '/w', read), null)
  })
})
