import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { after, describe, it } from 'node:test'
import {
  adoptMachineCheckout,
  guardedCarriedPath,
  packCheckout,
  packCheckoutArgv,
  parkChanges,
  readPackedCheckout,
  unpackCheckoutArgv,
  unparkChanges,
  type CarriedCheckout,
} from './thread-checkout-carry.ts'

const dirs: string[] = []
after(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
})

function temp(): string {
  const dir = mkdtempSync(join(tmpdir(), 'carry-test-'))
  dirs.push(dir)
  return dir
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-C', cwd, ...args], {
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@example.invalid',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@example.invalid',
    },
  }).trim()
}

function write(dir: string, path: string, text: string): void {
  mkdirSync(dirname(join(dir, path)), { recursive: true })
  writeFileSync(join(dir, path), text)
}

/** A repository on `work` with one commit, an edit and a new file left uncommitted. */
function workspace(): string {
  const dir = temp()
  git(dir, 'init', '-q', '-b', 'work')
  write(dir, 'a.txt', 'one\n')
  write(dir, 'gone.txt', 'bye\n')
  write(dir, '.gitignore', '.env\n')
  git(dir, 'add', '-A')
  git(dir, 'commit', '-q', '-m', 'first')
  write(dir, 'a.txt', 'one\nedited here\n')
  write(dir, 'new.txt', 'untracked here\n')
  rmSync(join(dir, 'gone.txt'))
  return dir
}

/** Run one of the machine scripts here, as the machine's Node would. */
function onMachine(argv: string[], stdin?: Buffer): string {
  const [execPath = '', ...args] = argv
  return execFileSync(execPath, args, {
    encoding: 'utf8',
    ...(stdin ? { input: stdin.toString('base64') } : {}),
  })
}

/** Move a workspace out: pack, unpack on a "machine" folder, park here. */
async function moveOut(
  here: string,
  threadId: string,
): Promise<{ carried: CarriedCheckout; root: string }> {
  const { bundle, carried: packed } = await packCheckout(here, threadId)
  const root = join(temp(), 'checkout')
  mkdirSync(root)
  onMachine(unpackCheckoutArgv(process.execPath, root, packed), bundle)
  const parked = await parkChanges(packed, threadId)
  return { carried: { ...packed, parked }, root }
}

function packBack(root: string, carried: CarriedCheckout): Buffer {
  return readPackedCheckout(onMachine(packCheckoutArgv(process.execPath, root, carried.base)))
}

describe('carrying a thread’s checkout to a machine and back', () => {
  it('makes the same checkout there, parks it here, and brings the machine’s work back', async () => {
    const here = workspace()
    const { carried, root } = await moveOut(here, 't1')
    assert.equal(carried.branch, 'work')
    assert.equal(carried.parked, carried.snapshot, 'the uncommitted changes are parked')
    assert.equal(git(here, 'status', '--porcelain'), '', 'the worktree here is clean')
    assert.equal(git(here, 'rev-parse', 'refs/copse/parked/t1'), carried.snapshot)

    // There: the branch at the base, with the changes still uncommitted.
    assert.equal(git(root, 'rev-parse', 'HEAD'), carried.base)
    assert.equal(git(root, 'symbolic-ref', '--short', 'HEAD'), 'work')
    assert.equal(readFileSync(join(root, 'a.txt'), 'utf8'), 'one\nedited here\n')
    assert.equal(readFileSync(join(root, 'new.txt'), 'utf8'), 'untracked here\n')
    assert.equal(existsSync(join(root, 'gone.txt')), false)

    // A turn there commits one change and leaves another uncommitted.
    write(root, 'machine.txt', 'committed there\n')
    git(root, 'add', 'machine.txt')
    git(root, 'commit', '-q', '-m', 'from the machine')
    write(root, 'a.txt', 'one\nedited here\nand there\n')

    const back = packBack(root, carried)
    const { applied, notice } = await adoptMachineCheckout(carried, 't1', back)
    assert.equal(applied.length, 1)
    assert.match(applied[0] ?? '', /from the machine/)
    assert.equal(
      notice,
      'From the machine: 1 commit on work, changing "a.txt", "gone.txt", "machine.txt", "new.txt".',
    )
    assert.equal(git(here, 'log', '-1', '--format=%s'), 'from the machine')
    assert.equal(readFileSync(join(here, 'machine.txt'), 'utf8'), 'committed there\n')
    assert.equal(readFileSync(join(here, 'a.txt'), 'utf8'), 'one\nedited here\nand there\n')
    assert.equal(readFileSync(join(here, 'new.txt'), 'utf8'), 'untracked here\n')
    assert.equal(existsSync(join(here, 'gone.txt')), false)
    assert.equal(git(here, 'status', '--porcelain'), 'M a.txt\n D gone.txt\n?? new.txt')
    assert.equal(git(here, 'for-each-ref', 'refs/copse'), '', 'the change arrived once')

    // Run again (the machine's copy could not be removed): nothing changes.
    const again = await adoptMachineCheckout(carried, 't1', back)
    assert.deepEqual(again, { notice: '', applied: [] })
    assert.equal(git(here, 'status', '--porcelain'), 'M a.txt\n D gone.txt\n?? new.txt')
  })

  it('loses nothing when two bring-backs of the thread run at once', async () => {
    const here = workspace()
    const { carried, root } = await moveOut(here, 't9')
    write(root, 'machine.txt', 'committed there\n')
    git(root, 'add', 'machine.txt')
    git(root, 'commit', '-q', '-m', 'from the machine')
    write(root, 'a.txt', 'one\nedited here\nand there\n')
    const back = packBack(root, carried)
    const results = await Promise.allSettled([
      adoptMachineCheckout(carried, 't9', back),
      adoptMachineCheckout(carried, 't9', back),
    ])
    assert.ok(results.some((result) => result.status === 'fulfilled'))
    // Both the user's change from before the move and the machine's are in the folder.
    assert.equal(readFileSync(join(here, 'a.txt'), 'utf8'), 'one\nedited here\nand there\n')
    assert.equal(readFileSync(join(here, 'new.txt'), 'utf8'), 'untracked here\n')
    assert.equal(existsSync(join(here, 'gone.txt')), false)
    assert.equal(git(here, 'status', '--porcelain'), 'M a.txt\n D gone.txt\n?? new.txt')
    assert.equal(git(here, 'log', '-1', '--format=%s'), 'from the machine')
  })

  it('leaves the change unstaged when an earlier bring-back stopped after moving the branch', async () => {
    const here = workspace()
    const { carried, root } = await moveOut(here, 't11')
    write(root, 'machine.txt', 'committed there\n')
    git(root, 'add', 'machine.txt')
    git(root, 'commit', '-q', '-m', 'from the machine')
    write(root, 'a.txt', 'one\nedited here\nand there\n')
    const back = packBack(root, carried)
    // As the run that loses a race to another, or stops before its last step,
    // leaves it: the branch moved, with the machine's change staged.
    await adoptMachineCheckout(carried, 't11', back)
    git(here, 'add', '-A')
    assert.equal(git(here, 'status', '--porcelain'), 'M  a.txt\nD  gone.txt\nA  new.txt')
    assert.deepEqual(await adoptMachineCheckout(carried, 't11', back), { notice: '', applied: [] })
    assert.equal(git(here, 'status', '--porcelain'), 'M a.txt\n D gone.txt\n?? new.txt')
  })

  it('keeps the machine’s work aside, once, when a content filter cannot be turned off', async () => {
    const here = workspace()
    const { carried, root } = await moveOut(here, 't10')
    write(root, 'there.txt', 'from there\n')
    const back = packBack(root, carried)
    git(here, 'config', 'filter.my filter.smudge', 'cat')
    const { notice } = await adoptMachineCheckout(carried, 't10', back)
    assert.match(notice, /content filter configured here could not be turned off/)
    assert.match(notice, /copse-from-machine\/t10,/)
    assert.equal(git(here, 'show', 'copse-from-machine/t10:there.txt'), 'from there')
    assert.equal(readFileSync(join(here, 'a.txt'), 'utf8'), 'one\nedited here\n')
    // Run again, as after a crash before the placement noted it: the same branch.
    const again = await adoptMachineCheckout(carried, 't10', back)
    assert.match(again.notice, /copse-from-machine\/t10,/)
    assert.equal(
      git(here, 'for-each-ref', '--format=%(refname)', 'refs/heads/copse-from-machine'),
      'refs/heads/copse-from-machine/t10',
    )
  })

  it('brings back a machine that made no commits', async () => {
    const here = workspace()
    const { carried, root } = await moveOut(here, 't2')
    const back = packBack(root, carried)
    const { applied } = await adoptMachineCheckout(carried, 't2', back)
    assert.deepEqual(applied, [])
    assert.equal(readFileSync(join(here, 'a.txt'), 'utf8'), 'one\nedited here\n')
    assert.equal(git(here, 'rev-parse', 'HEAD'), carried.base)
  })

  it('keeps the machine’s work on a branch when the folder changed here, keeping the parked changes', async () => {
    const here = workspace()
    const { carried, root } = await moveOut(here, 't3')
    write(root, 'there.txt', 'from there\n')
    const back = packBack(root, carried)
    write(here, 'a.txt', 'edited here while away\n')
    const { notice } = await adoptMachineCheckout(carried, 't3', back)
    assert.match(notice, /folder changed on this computer/)
    assert.match(notice, /copse-from-machine\/t3/)
    assert.match(notice, /kept under refs\/copse\/parked\/t3/)
    assert.equal(readFileSync(join(here, 'a.txt'), 'utf8'), 'edited here while away\n')
    assert.equal(git(here, 'rev-parse', 'refs/copse/parked/t3'), carried.snapshot)
    assert.equal(git(here, 'show', 'copse-from-machine/t3:there.txt'), 'from there')
    assert.equal(git(here, 'rev-parse', 'HEAD'), carried.base, 'the branch here did not move')
  })

  it('keeps the machine’s work when the branch moved here, or on the machine went its own way', async () => {
    const moved = workspace()
    const out = await moveOut(moved, 't4')
    const back = packBack(out.root, out.carried)
    write(moved, 'later.txt', 'later\n')
    git(moved, 'add', 'later.txt')
    git(moved, 'commit', '-q', '-m', 'here meanwhile')
    const head = git(moved, 'rev-parse', 'HEAD')
    const kept = await adoptMachineCheckout(out.carried, 't4', back)
    assert.match(kept.notice, /work moved on this computer meanwhile/)
    assert.equal(git(moved, 'rev-parse', 'HEAD'), head)

    const switched = workspace()
    const away = await moveOut(switched, 't5')
    git(switched, 'switch', '-q', '-c', 'other')
    const other = await adoptMachineCheckout(away.carried, 't5', packBack(away.root, away.carried))
    assert.match(other.notice, /work moved on this computer meanwhile/)
    assert.equal(git(switched, 'rev-parse', 'work'), away.carried.base)

    // The machine rewrote the base: nothing moves here, and the parked changes come back.
    const rewritten = workspace()
    const there = await moveOut(rewritten, 't6')
    git(there.root, 'commit', '-q', '--amend', '-m', 'rewritten there')
    const result = await adoptMachineCheckout(
      there.carried,
      't6',
      packBack(there.root, there.carried),
    )
    assert.match(result.notice, /does not follow on/)
    assert.match(result.notice, /back in the folder/)
    assert.equal(git(rewritten, 'rev-parse', 'HEAD'), there.carried.base)
    assert.equal(readFileSync(join(rewritten, 'a.txt'), 'utf8'), 'one\nedited here\n')
    assert.equal(git(rewritten, 'for-each-ref', 'refs/copse/parked'), '')
    assert.equal(
      git(rewritten, 'log', '-1', '--format=%s', 'copse-from-machine/t6^'),
      'rewritten there',
    )
  })

  it('writes nothing here that runs a program, or that leaves the checkout', async () => {
    const cases: [string, (root: string) => void, RegExp][] = [
      [
        'hooks',
        (root): void => {
          write(root, '.copse/hooks.json', '{}')
        },
        /\.copse\/hooks\.json/,
      ],
      [
        'claude',
        (root): void => {
          write(root, '.Claude/Settings.json', '{}')
        },
        /Settings\.json/,
      ],
      [
        'vscode',
        (root): void => {
          write(root, 'sub/.vscode/tasks.json', '{}')
        },
        /tasks\.json/,
      ],
      [
        'attrs',
        (root): void => {
          write(root, '.gitattributes', '* filter=x\n')
        },
        /\.gitattributes/,
      ],
      [
        'envrc',
        (root): void => {
          write(root, '.envrc', 'echo\n')
        },
        /\.envrc/,
      ],
      [
        'link',
        (root): void => {
          symlinkSync('/etc', join(root, 'etc'))
        },
        /symbolic link \("etc"\)/,
      ],
      [
        'ignored',
        (root): void => {
          write(root, '.gitignore', '')
          write(root, '.env', 'from the machine\n')
        },
        /replace \.env/,
      ],
    ]
    for (const [name, change, why] of cases) {
      const here = workspace()
      write(here, '.env', 'this computer’s own\n')
      const { carried, root } = await moveOut(here, name)
      change(root)
      const { notice } = await adoptMachineCheckout(carried, name, packBack(root, carried))
      assert.match(notice, why, name)
      assert.match(notice, /did not come into/, name)
      assert.equal(git(here, 'rev-parse', 'HEAD'), carried.base, name)
      assert.equal(readFileSync(join(here, '.env'), 'utf8'), 'this computer’s own\n', name)
      assert.equal(readFileSync(join(here, 'a.txt'), 'utf8'), 'one\nedited here\n', name)
      assert.equal(existsSync(join(here, 'etc')), false, name)
    }
  })

  const loadedHere: [string, (here: string) => void, string, RegExp][] = [
    [
      'dotenv',
      (here): void => {
        write(here, '.envrc', 'dotenv .envrc-vars\n')
        git(here, 'add', '.envrc')
        git(here, 'commit', '-q', '-m', 'direnv')
      },
      '.envrc-vars',
      /"\.envrc-vars" is (?:named in this checkout’s \.envrc|a file this checkout’s configuration)/,
    ],
    [
      'include',
      (here): void => {
        git(here, 'config', 'include.path', '../extra.gitconfig')
      },
      'extra.gitconfig',
      /"extra\.gitconfig" is a file this checkout’s configuration loads or runs/,
    ],
    [
      'hooks-path',
      (here): void => {
        git(here, 'config', 'core.hooksPath', 'tools/hooks')
      },
      'tools/hooks/post-checkout',
      /"tools\/hooks\/post-checkout" is a file this checkout’s configuration/,
    ],
    [
      'source',
      (here): void => {
        commit(here, { '.envrc': 'source scripts/env.sh\n', 'scripts/env.sh': 'export A=1\n' })
      },
      'scripts/env.sh',
      /"scripts\/env\.sh" is named in this checkout’s \.envrc/,
    ],
    [
      'path-add',
      (here): void => {
        commit(here, { '.envrc': 'PATH_add ./bin/\n' })
      },
      'bin/git',
      /"bin\/git" is named in this checkout’s \.envrc/,
    ],
    [
      'variable',
      (here): void => {
        commit(here, { '.envrc': 'source_env "$HOME/conf/env"\n' })
      },
      'src/anything.ts',
      /this checkout’s \.envrc is too complex to check safely/,
    ],
    [
      'glob-loop',
      (here): void => {
        commit(here, { '.envrc': 'for f in .envrc.d/*.sh; do\n  source "$f"\ndone\n' })
      },
      'src/anything.ts',
      /this checkout’s \.envrc is too complex to check safely/,
    ],
    [
      'and-list',
      (here): void => {
        commit(here, { '.envrc': 'f=x\n[ -f x ] && . "$f"\n' })
      },
      'src/anything.ts',
      /this checkout’s \.envrc is too complex to check safely/,
    ],
    [
      'use-flake',
      (here): void => {
        commit(here, { '.envrc': 'use flake\n', 'flake.nix': '{ }\n' })
      },
      'flake.nix',
      /this checkout’s \.envrc is too complex to check safely/,
    ],
    [
      'layout',
      (here): void => {
        commit(here, { '.envrc': 'layout python\n' })
      },
      'python/x.py',
      /this checkout’s \.envrc is too complex to check safely/,
    ],
    [
      'option-value',
      (here): void => {
        commit(here, { '.envrc': 'export NODE_OPTIONS=--require=./x.js\n' })
      },
      'x.js',
      /this checkout’s \.envrc is too complex to check safely/,
    ],
    [
      'path-variable',
      (here): void => {
        commit(here, { '.envrc': 'export PATH=bin:$PATH\n' })
      },
      'src/anything.ts',
      /this checkout’s \.envrc is too complex to check safely/,
    ],
    [
      'path-literal',
      (here): void => {
        commit(here, { '.envrc': 'export PATH=tools:/usr/bin\n' })
      },
      'tools/git',
      /"tools\/git" is named in this checkout’s \.envrc/,
    ],
    [
      'list-value',
      (here): void => {
        commit(here, { '.envrc': 'export PYTHONPATH=lib:src\n' })
      },
      'lib/sitecustomize.py',
      /"lib\/sitecustomize\.py" is named in this checkout’s \.envrc/,
    ],
    [
      'whole-checkout',
      (here): void => {
        commit(here, { '.envrc': 'PATH_add .\n' })
      },
      'src/anything.ts',
      /this checkout’s \.envrc names the whole checkout/,
    ],
    [
      'pwd-bin',
      (here): void => {
        commit(here, { '.envrc': 'PATH_add "$PWD/bin"\n' })
      },
      'bin/git',
      /"bin\/git" is named in this checkout’s \.envrc/,
    ],
    [
      'parent',
      (here): void => {
        commit(here, { '.envrc': `source ../${basename(here)}/env.sh\n` })
      },
      'env.sh',
      /this checkout’s \.envrc is too complex to check safely/,
    ],
    [
      'continued',
      (here): void => {
        commit(here, { '.envrc': 'watch_file \\\n  conf/settings.sh\n' })
      },
      'conf/settings.sh',
      /"conf\/settings\.sh" is named in this checkout’s \.envrc/,
    ],
    [
      'gpg',
      (here): void => {
        git(here, 'config', 'gpg.program', './tools/sign')
      },
      'tools/sign',
      /"tools\/sign" is a file this checkout’s configuration loads or runs/,
    ],
    [
      'alias',
      (here): void => {
        git(here, 'config', 'alias.t', '!sh ./tools/t.sh --fast')
      },
      'tools/t.sh',
      /"tools\/t\.sh" is a file this checkout’s configuration loads or runs/,
    ],
    [
      'textconv',
      (here): void => {
        git(here, 'config', 'diff.bin.textconv', 'conv/show')
      },
      'conv/show',
      /"conv\/show" is a file this checkout’s configuration loads or runs/,
    ],
    [
      'diff-command',
      (here): void => {
        git(here, 'config', 'diff.probe.command', './tools/diffdriver')
      },
      'tools/diffdriver',
      /"tools\/diffdriver" is a file this checkout’s configuration loads or runs/,
    ],
    [
      'quoted-path',
      (here): void => {
        git(here, 'config', 'diff.probe.command', '"./tools/diff driver" --fast')
      },
      'tools/diff driver',
      /"tools\/diff driver" is a file this checkout’s configuration loads or runs/,
    ],
    [
      'glob',
      (here): void => {
        git(here, 'config', 'alias.t', '!sh ./scripts/*.sh')
      },
      'scripts/added.sh',
      /"scripts\/added\.sh" is a file this checkout’s configuration loads or runs/,
    ],
    [
      'git-variable',
      (here): void => {
        git(here, 'config', 'alias.r', '!sh ${PWD}/tools/run')
      },
      'tools/run',
      /"tools\/run" is a file this checkout’s configuration loads or runs/,
    ],
    [
      'linked-folder',
      (here): void => {
        write(here, 'real/.keep', '')
        symlinkSync('real', join(here, 'linked'))
        git(here, 'add', 'real/.keep', 'linked')
        git(here, 'commit', '-q', '-m', 'linked folder')
        git(here, 'config', 'include.path', '../linked/extra.gitconfig')
      },
      'real/extra.gitconfig',
      /"real\/extra\.gitconfig" is a file this checkout’s configuration loads or runs/,
    ],
  ]
  /** Commit just these files, leaving the workspace's own edits uncommitted. */
  function commit(here: string, files: Record<string, string>): void {
    for (const [path, text] of Object.entries(files)) write(here, path, text)
    git(here, 'add', ...Object.keys(files))
    git(here, 'commit', '-q', '-m', 'configure')
  }

  it('still brings back what an .envrc does not name', async () => {
    const here = workspace()
    commit(here, {
      '.envrc': '# tools\nPATH_add "$PWD/bin"\nexport LEVEL=debug # quiet\nlog_status ready\n',
    })
    const { carried, root } = await moveOut(here, 'envrc-other')
    write(root, 'src/binary.ts', 'from the machine\n')
    write(root, 'python/x.py', 'from the machine\n')
    const { notice } = await adoptMachineCheckout(carried, 'envrc-other', packBack(root, carried))
    assert.doesNotMatch(notice, /did not come into/)
    assert.equal(readFileSync(join(here, 'src/binary.ts'), 'utf8'), 'from the machine\n')
    assert.equal(readFileSync(join(here, 'python/x.py'), 'utf8'), 'from the machine\n')
  })

  it('reads a glob in a setting Git takes literally as text, not as the whole checkout', async () => {
    const here = workspace()
    git(here, 'config', 'safe.directory', '*')
    git(here, 'config', 'remote.origin.fetch', '+refs/heads/*:refs/remotes/origin/*')
    const { carried, root } = await moveOut(here, 'literal-glob')
    write(root, 'src/binary.ts', 'from the machine\n')
    const { notice } = await adoptMachineCheckout(carried, 'literal-glob', packBack(root, carried))
    assert.doesNotMatch(notice, /did not come into/)
    assert.equal(readFileSync(join(here, 'src/binary.ts'), 'utf8'), 'from the machine\n')
  })

  for (const [name, configure, added, why] of loadedHere)
    it(`writes no file this checkout’s own config loads or runs (${name})`, async () => {
      const here = workspace()
      configure(here)
      const { carried, root } = await moveOut(here, name)
      write(root, added, '[user]\n\tname = from the machine\n')
      const { notice } = await adoptMachineCheckout(carried, name, packBack(root, carried))
      assert.match(notice, why, name)
      assert.match(notice, /did not come into/, name)
      assert.equal(git(here, 'rev-parse', 'HEAD'), carried.base, name)
      const landed = existsSync(join(here, added)) ? readFileSync(join(here, added), 'utf8') : ''
      assert.doesNotMatch(landed, /from the machine/, name)
    })

  it('runs none of this computer’s content filters on what comes back', async () => {
    const here = workspace()
    write(here, '.gitattributes', '*.txt filter=probe\n')
    git(here, 'add', '.gitattributes')
    git(here, 'commit', '-q', '-m', 'attributes')
    const { carried, root } = await moveOut(here, 't7')
    write(root, 'a.txt', 'changed there\n')
    const marker = join(temp(), 'ran')
    git(here, 'config', 'filter.probe.smudge', `touch ${marker}; cat`)
    git(here, 'config', 'filter.probe.process', `touch ${marker}`)
    git(here, 'config', 'filter.probe.required', 'true')
    const { notice } = await adoptMachineCheckout(carried, 't7', packBack(root, carried))
    assert.match(notice, /From the machine/)
    assert.equal(readFileSync(join(here, 'a.txt'), 'utf8'), 'changed there\n')
    assert.equal(existsSync(marker), false, 'no filter program ran')
  })

  it('puts the changes back when a move does not happen, and refuses a folder that changed meanwhile', async () => {
    const here = workspace()
    const before = git(here, 'status', '--porcelain')
    const { carried: packed } = await packCheckout(here, 't8')
    write(here, 'a.txt', 'edited during the copy\n')
    await assert.rejects(parkChanges(packed, 't8'), /changed while it was being copied/)
    assert.equal(readFileSync(join(here, 'a.txt'), 'utf8'), 'edited during the copy\n')
    write(here, 'a.txt', 'one\nedited here\n')

    const parked = await parkChanges(packed, 't8')
    assert.equal(git(here, 'status', '--porcelain'), '')
    await unparkChanges({ ...packed, parked }, 't8')
    assert.equal(readFileSync(join(here, 'a.txt'), 'utf8'), 'one\nedited here\n')
    assert.equal(readFileSync(join(here, 'new.txt'), 'utf8'), 'untracked here\n')
    assert.equal(git(here, 'status', '--porcelain'), before)
    assert.equal(git(here, 'for-each-ref', 'refs/copse/parked'), '')
    // A let-go tried again after it put them back finds nothing to put back.
    await unparkChanges({ ...packed, parked }, 't8')
    assert.equal(readFileSync(join(here, 'a.txt'), 'utf8'), 'one\nedited here\n')
    assert.equal(git(here, 'status', '--porcelain'), before)
    // A folder Git cannot read is not a ref that is gone: this rejects, so a
    // let-go keeps its note to look for the changes again.
    await assert.rejects(unparkChanges({ ...packed, workspace: join(here, 'gone'), parked }, 't8'))
  })

  it('never parks over an earlier park, or a repository git does not track', async () => {
    const here = workspace()
    const { carried } = await moveOut(here, 't9')
    git(here, 'update-ref', '-d', 'refs/copse/parked/t9')
    await unparkChanges(carried, 't9')
    write(here, 'a.txt', 'again\n')
    git(here, 'update-ref', 'refs/copse/parked/t9', carried.snapshot)
    const { carried: second } = await packCheckout(here, 't9')
    await assert.rejects(parkChanges(second, 't9'), /An earlier move left/)
    assert.equal(readFileSync(join(here, 'a.txt'), 'utf8'), 'again\n')

    const nested = workspace()
    git(join(nested), 'init', '-q', 'library')
    write(join(nested, 'library'), 'x.txt', 'x\n')
    git(join(nested, 'library'), 'add', '-A')
    git(join(nested, 'library'), 'commit', '-q', '-m', 'lib')
    await assert.rejects(packCheckout(nested, 't10'), /a repository that git does not track/)
    assert.equal(readFileSync(join(nested, 'new.txt'), 'utf8'), 'untracked here\n')
  })

  it('refuses a detached checkout, and a copy cut short', async () => {
    const here = workspace()
    git(here, 'checkout', '-q', '--detach')
    await assert.rejects(packCheckout(here, 't11'), /not on a branch/)
    assert.throws(() => readPackedCheckout('abcd\nend 9'), /did not come back whole/)
    assert.throws(
      () =>
        unpackCheckoutArgv('node', '/r', { branch: '--upload-pack=x', base: 'a', snapshot: 'b' }),
      /malformed/,
    )
    assert.throws(() => packCheckoutArgv('node', '/r', 'HEAD'), /malformed/)
  })

  it('guards paths as a case-insensitive folder sees them', () => {
    assert.equal(guardedCarriedPath('src/index.ts'), null)
    assert.equal(guardedCarriedPath('.claude/skills/x.md'), null)
    assert.notEqual(guardedCarriedPath('.GIT/hooks/post-checkout'), null)
    assert.notEqual(guardedCarriedPath('a/.git./config'), null)
    assert.notEqual(guardedCarriedPath('../x'), null)
    assert.notEqual(guardedCarriedPath('.Codex/config.toml'), null)
    assert.notEqual(guardedCarriedPath('pkg/.gitmodules'), null)
    assert.notEqual(guardedCarriedPath('.claude/hooks/run.sh'), null)
    assert.notEqual(guardedCarriedPath('.mcp.json'), null)
  })
})
