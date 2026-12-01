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

  it('searches every parent directory for the project file', () => {
    const read = reader({ '/w/Taskfile.yml': 'tasks:\n  work:\n    cmds: [gh pr merge 12]\n' })
    const deep = `/w/${Array.from({ length: 12 }, () => 'd').join('/')}`
    assert.deepEqual(taskRecipe(['task', 'work'], deep, read)?.lines, ['gh pr merge 12'])
  })

  it('reads the file or directory that --justfile, --taskfile and --dir choose', () => {
    const read = reader({
      '/w/justfile': 'work:\n    echo safe\n',
      '/w/sub/justfile': 'work:\n    gh pr merge 12\n',
      '/w/Taskfile.yml': 'tasks:\n  work:\n    cmds: [echo safe]\n',
      '/w/custom.yml': 'tasks:\n  work:\n    cmds: [gh pr merge 12]\n',
      '/w/sub/Taskfile.yml': 'tasks:\n  work:\n    cmds: [gh pr merge 13]\n',
    })
    const just = taskRecipe(['just', '-f', 'sub/justfile', 'work'], '/w', read)
    assert.deepEqual(just?.lines, ['gh pr merge 12'])
    assert.equal(just.dir, '/w/sub')
    const workdir = taskRecipe(['just', '--justfile=sub/justfile', '-d', 'x', 'work'], '/w', read)
    assert.equal(workdir?.dir, '/w/x')
    const custom = taskRecipe(['task', '--taskfile=custom.yml', 'work'], '/w', read)
    assert.deepEqual(custom?.lines, ['gh pr merge 12'])
    assert.deepEqual(taskRecipe(['task', '-t', 'sub', 'work'], '/w', read)?.lines, [
      'gh pr merge 13',
    ])
    assert.deepEqual(taskRecipe(['task', '--dir', 'sub', 'work'], '/w', read)?.lines, [
      'gh pr merge 13',
    ])
    const unplaced = taskRecipe(['task', '--taskfile', '$FILE', 'work'], '/w', read)
    assert.match(unplaced?.reasons[0] ?? '', /cannot place/)
  })

  it('keeps a quoted flow-list item whole', () => {
    const read = reader({
      '/w/Taskfile.yml': `tasks:\n  work:\n    cmds: ['echo "safe, gh pr merge 12"', echo b]\n`,
    })
    assert.deepEqual(taskRecipe(['task', 'work'], '/w', read)?.lines, [
      'echo "safe, gh pr merge 12"',
      'echo b',
    ])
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
