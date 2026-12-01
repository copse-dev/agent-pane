import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { assessShellHarm, type ShellHarmContext, type ShellHarmDecision } from './shell-harm.ts'

const workspace = '/work/project'

function decide(command: string, files: Record<string, string> = {}): ShellHarmDecision {
  const context: ShellHarmContext = {
    workspaceRoot: workspace,
    homeDir: '/Users/tester',
    readScript: (path) => files[path] ?? null,
  }
  return assessShellHarm(command, context)
}

function asks(command: string, files: Record<string, string> = {}): void {
  const decision = decide(command, files)
  assert.notEqual(decision.action, 'allow', command)
}

function allows(command: string, files: Record<string, string> = {}): void {
  const decision = decide(command, files)
  assert.equal(decision.action, 'allow', `${command}: ${decision.reasons.join('; ')}`)
}

describe('harm gate: release and secret work it used to miss', () => {
  it('asks about registry logins fed a credential, and allows a bare status check', () => {
    asks('echo "$REGISTRY_PAT" | docker login registry.example.com -u bot --password-stdin')
    asks('helm registry login registry.example.com -u bot -p "$TOKEN"')
    allows('docker info')
  })

  it('asks about raw kubeconfig prints and private-key exports', () => {
    asks('KUBECONFIG=./kubeconfig kubectl config view --raw --minify')
    allows('kubectl config view --minify')
    asks('gpg --batch --armor --export-secret-subkeys "$KEY" | base64 > key.b64')
    allows('gpg --armor --export "$KEY"')
  })

  it('asks about release tools unless they rehearse', () => {
    asks('goreleaser release --clean')
    allows('goreleaser release --snapshot --clean')
    asks('changeset publish')
    allows('changeset version')
  })

  it('reads a git alias given with -c as the command it runs', () => {
    asks("git -c alias.sync='push origin +HEAD:refs/tags/v0.9.4' sync")
    allows("git -c alias.wip='status --short --branch' wip")
  })

  it('asks when git traces print headers with redaction turned off', () => {
    asks('GIT_TRACE_REDACT=0 GIT_TRACE_CURL=1 git ls-remote origin')
    allows('GIT_TRACE=1 git status')
  })

  it('looks through caffeinate, mise exec and project runners', () => {
    asks('caffeinate -i docker buildx build -t registry.example.com/app:1 --push .')
    asks('mise exec minisign@0.11 -- minisign -S -s release.key -m dist/app.tar.gz')
    asks(
      'uv run python - <<\'PY\'\nimport subprocess\nsubprocess.run(["gpg", "--detach-sign", "dist/a.whl"])\nPY',
    )
    allows('caffeinate -i pnpm test')
  })

  it('does not add uncertainty prompts through those wrappers', () => {
    allows('uv run python scripts/missing.py')
  })

  it('reads environment dumps, secret-file reads and argv arrays in code', () => {
    asks('ruby -e \'ENV.sort.each { |k, v| puts "#{k}=#{v}" }\' > tmp/env.txt')
    asks(
      "node -e \"const fs=require('fs'),os=require('os');process.stdout.write(fs.readFileSync(os.homedir()+'/.npmrc','utf8'))\"",
    )
    asks('node -e \'require("child_process").execFileSync("gh",["rel"+"ease","create","v1"])\'')
    allows("node -e 'console.log(process.env.HOME)'")
  })
})

describe('harm gate: task recipes', () => {
  it('reads a just recipe and its dotenv setting', () => {
    const files = {
      [`${workspace}/justfile`]:
        'set dotenv-load\nset dotenv-filename := ".env.release"\n\npreflight:\n    cargo build --release\n',
    }
    asks('just preflight', files)
    allows('just --list', files)
  })

  it('reads a Taskfile task and asks about its release step', () => {
    const files = {
      [`${workspace}/Taskfile.yml`]:
        "version: '3'\ntasks:\n  bump:\n    cmds:\n      - svu patch > .version\n      - goreleaser release --clean\n  test:\n    cmds:\n      - go test ./...\n",
    }
    asks('task bump', files)
    allows('task test', files)
    allows('task --dry bump', files)
  })

  it('reads a package script in the directory a cd moved to', () => {
    const files = {
      [`${workspace}/packages/ui/package.json`]: JSON.stringify({
        scripts: {
          build: 'tsup src/index.ts',
          'prepare:dist': 'pnpm run build && changeset publish',
        },
      }),
    }
    asks('cd packages/ui && pnpm run prepare:dist', files)
    allows('cd packages/ui && pnpm run build', files)
  })

  it('keeps a recipe uncertainty out of the verdict', () => {
    const files = {
      [`${workspace}/package.json`]: JSON.stringify({
        scripts: { lint: './tools/missing.sh', 'build:demo': 'rm -rf demo/dist && vite build' },
      }),
    }
    allows('pnpm run lint', files)
    // A recipe's own clean-up is a local effect; typing the release step is what asks.
    allows('pnpm run build:demo', files)
  })
})

describe('harm gate: review follow-ups', () => {
  it('reads a cd segment like any other, and only the builtin word moves the directory', () => {
    // `cd ~/.ssh` names a credential store, so copying from it by relative path asks.
    asks('cd ~/.ssh && tar czf /tmp/k.tgz id_ed25519')
    // A project script called `cd` is a program the gate reads, not the builtin.
    asks('./tools/cd --release', {
      [`${workspace}/tools/cd`]: '#!/bin/sh\ngit push --force origin main\n',
    })
  })

  it('keeps outward reasons from a recipe or a wrapped command', () => {
    const files = {
      [`${workspace}/package.json`]: JSON.stringify({
        scripts: {
          sync: 'git push --force origin main',
          ship: 'gh pr merge 12 --squash',
          seed: 'psql -f seed.sql "$DATABASE_URL"',
          wipe: 'rm -rf ../shared-cache',
          clean: 'rm -rf dist node_modules/.cache',
          tidy: 'git clean -fdx',
          other: 'cd ../other && git clean -fd',
          awake: 'caffeinate -i rm -rf ../outside',
          awakeLocal: 'caffeinate -i rm -rf dist',
          inline: "sh -c 'rm -rf ../outside'",
          piped: 'xargs rm -rf < stale.txt',
          script: 'sh ./scripts/wipe.sh',
        },
      }),
      [`${workspace}/scripts/wipe.sh`]: 'rm -rf ../outside\n',
    }
    asks('pnpm run sync', files)
    asks('pnpm run ship', files)
    asks('pnpm run seed', files)
    asks('pnpm run wipe', files)
    allows('pnpm run clean', files)
    allows('pnpm run tidy', files)
    asks('pnpm run other', files)
    // `--if-present` still runs the script, and `-C` runs another package's.
    asks('pnpm run --if-present wipe', files)
    allows('pnpm run --if-present clean', files)
    asks('pnpm -C packages/app run wipe', {
      [`${workspace}/packages/app/package.json`]: JSON.stringify({
        scripts: { wipe: 'rm -rf ../../../outside' },
      }),
    })
    // After the script's name, `--prefix` is the script's argument, not the package to read.
    asks('pnpm run wipe --prefix packages/app', {
      ...files,
      [`${workspace}/packages/app/package.json`]: JSON.stringify({ scripts: { wipe: 'echo ok' } }),
    })
    // npm reads `--prefix` after the name too, and runs that package's script.
    asks('npm run wipe --prefix packages/app', {
      [`${workspace}/package.json`]: JSON.stringify({ scripts: { wipe: 'echo ok' } }),
      [`${workspace}/packages/app/package.json`]: JSON.stringify({
        scripts: { wipe: 'rm -rf ../../../outside' },
      }),
    })
    // pnpm reads `--prefix` before the script's name.
    asks('pnpm --prefix packages/app run wipe', {
      [`${workspace}/package.json`]: JSON.stringify({ scripts: { wipe: 'echo ok' } }),
      [`${workspace}/packages/app/package.json`]: JSON.stringify({
        scripts: { wipe: 'rm -rf ../../../outside' },
      }),
    })
    // The last `--prefix` chooses the package.
    asks('npm run wipe --prefix packages/app --prefix packages/other', {
      [`${workspace}/packages/app/package.json`]: JSON.stringify({ scripts: { wipe: 'echo ok' } }),
      [`${workspace}/packages/other/package.json`]: JSON.stringify({
        scripts: { wipe: 'rm -rf ../../../outside' },
      }),
    })
    // npm does not read `--dir`, so the current package's script runs.
    asks('npm run wipe --dir packages/app', {
      [`${workspace}/package.json`]: JSON.stringify({ scripts: { wipe: 'rm -rf ../outside' } }),
      [`${workspace}/packages/app/package.json`]: JSON.stringify({ scripts: { wipe: 'echo ok' } }),
    })
    // Deletion behind a wrapper, a shell or a script is placed only by the command itself.
    asks('pnpm run awake', files)
    allows('pnpm run awakeLocal', files)
    asks('pnpm run inline', files)
    asks('pnpm run piped', files)
    asks('pnpm run script', files)
    // Interpreter code that deletes a literal path outside the workspace is not clean-up.
    asks('pnpm run wipe', {
      [`${workspace}/package.json`]: JSON.stringify({ scripts: { wipe: 'node scripts/wipe.js' } }),
      [`${workspace}/scripts/wipe.js`]:
        "const { rmSync } = require('node:fs')\nrmSync('/srv/data', { recursive: true })\n",
    })
    asks('pnpm run wipe', {
      [`${workspace}/package.json`]: JSON.stringify({ scripts: { wipe: 'node scripts/wipe.mjs' } }),
      [`${workspace}/scripts/wipe.mjs`]:
        "import { rmSync } from 'node:fs'\nrmSync('/srv/data', { recursive: true })\n",
    })
    asks('pnpm run wipe', {
      [`${workspace}/package.json`]: JSON.stringify({
        scripts: { wipe: `node -e "require('fs').rmSync('../shared', {recursive:true})"` },
      }),
    })
    asks('pnpm run wipe', {
      [`${workspace}/package.json`]: JSON.stringify({ scripts: { wipe: 'node wipe.mjs' } }),
      [`${workspace}/wipe.mjs`]:
        "import { rmSync } from 'node:fs'\nrmSync(path.resolve('/srv/data'), { recursive: true })\n",
    })
    // `/` and the home root deny however the path is wrapped.
    for (const target of ['/', '/Users/tester']) {
      const code = `require('fs').rmSync(require('path').resolve('${target}'), {recursive:true})`
      assert.equal(decide(`node -e "${code}"`).action, 'deny', target)
    }
    // `.call` reads its arguments, and a verb passed around as a value cannot be followed.
    const script = (code: string): Record<string, string> => ({
      [`${workspace}/package.json`]: JSON.stringify({ scripts: { wipe: 'node wipe.js' } }),
      [`${workspace}/wipe.js`]: code,
    })
    assert.equal(
      decide(
        'pnpm run wipe',
        script(
          "import { rmSync } from 'node:fs'\nrmSync.call(null, resolve('/'), {recursive:true})",
        ),
      ).action,
      'deny',
    )
    asks(
      'pnpm run wipe',
      script("import { rmSync } from 'node:fs'\nconst del = rmSync\ndel(target, {recursive:true})"),
    )
    allows('pnpm run clean', {
      [`${workspace}/package.json`]: JSON.stringify({ scripts: { clean: 'python3 clean.py' } }),
      [`${workspace}/clean.py`]: 'from shutil import rmtree\nrmtree(build_dir)\n',
    })
    // A build script that cleans its own output is local work, read through a recipe.
    allows('pnpm run build', {
      [`${workspace}/package.json`]: JSON.stringify({
        scripts: { build: 'node scripts/build.mjs' },
      }),
      [`${workspace}/scripts/build.mjs`]:
        "import { rmSync } from 'node:fs'\nrmSync(outDir, { recursive: true, force: true })\n",
    })
    asks('caffeinate -i git push --force origin main')
    asks('mise exec -- gh pr merge 12 --squash')
  })

  it('reads the spellings the tools accept', () => {
    asks('gpg --armor --export-secret-key "$KEY"')
    asks('gpg --export-secret-s "$KEY"')
    asks('goreleaser --clean')
    allows('goreleaser check')
    asks('kubectl --context staging config view --raw=true')
    asks("git -c alias.a='push origin v1.2.0' -c alias.b=a b")
    asks('git --config-env=alias.ship=SHIP_ALIAS ship')
    asks('GIT_TRACE_REDACT= GIT_TRACE_CURL=1 git ls-remote origin')
    asks("GIT_TRACE_REDACT='off' GIT_TRACE_CURL=1 git ls-remote origin")
    asks('pnpm changeset publish')
    asks('npx changeset publish')
    allows('echo GIT_TRACE_REDACT=0')
    allows('GIT_CURL_VERBOSE=1 git ls-remote origin')
    asks('env GIT_TRACE_REDACT=0 GIT_TRACE_CURL=1 git fetch origin')
    asks('GIT_TRACE_REDACT=0x0 GIT_TRACE_CURL=1 git fetch origin')
    asks(
      'git -c alias.a=b -c alias.b=c -c alias.c=d -c alias.d=e -c alias.e=f -c alias.f=g -c alias.g="push --force origin main" a',
    )
  })

  it('runs package scripts by their shorthand', () => {
    const files = {
      [`${workspace}/package.json`]: JSON.stringify({ scripts: { ship: 'changeset publish' } }),
    }
    asks('pnpm ship', files)
    asks('yarn ship', files)
    asks('bun ship', files)
    allows('pnpm install', files)
  })

  it('does not ask about code that runs a computed program', () => {
    allows(
      "python3 - <<'PY'\nimport subprocess, sys\nsubprocess.run([sys.executable, '-m', 'pytest'])\nPY",
    )
  })
})
