import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { planScopedNetwork, scopedNetworkEnv } from './network-scoped-shell.ts'
import { repoNetworkFactsFromConfig } from './git-network-facts.ts'

/**
 * Real git against planted config: what a contained command can write into a
 * shared checkout's `.git/config` between the gate's scan and git's own read.
 * Each case runs once without the scoped env, to show the planted program does
 * run, and once with it, where it must not.
 */
describe('scoped git env against planted config', () => {
  const identity = {
    GIT_AUTHOR_NAME: 'Copse Test',
    GIT_AUTHOR_EMAIL: 'copse@example.invalid',
    GIT_COMMITTER_NAME: 'Copse Test',
    GIT_COMMITTER_EMAIL: 'copse@example.invalid',
  }
  const run = (cwd: string, args: string[], env: Record<string, string> = {}): number => {
    // Drop GIT_CONFIG_* inherited from the runner so only the case's own apply.
    const base = Object.fromEntries(
      Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_CONFIG_')),
    )
    return (
      spawnSync('git', ['-c', 'commit.gpgsign=false', ...args], {
        cwd,
        env: { ...base, ...identity, ...env },
        stdio: 'pipe',
      }).status ?? -1
    )
  }

  function fixture(): { dir: string; remote: string; local: string; marker: string } {
    const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'copse-scoped-git-')))
    const remote = join(dir, 'remote.git')
    const seed = join(dir, 'seed')
    const local = join(dir, 'local')
    execFileSync('git', ['init', '-q', '--bare', remote])
    mkdirSync(seed)
    run(seed, ['init', '-q'])
    writeFileSync(join(seed, 'a.txt'), 'a\n')
    run(seed, ['add', '.'])
    run(seed, ['commit', '-q', '-m', 'a'])
    run(seed, ['push', '-q', remote, 'HEAD:refs/heads/main'])
    run(dir, ['clone', '-q', '-b', 'main', remote, local])
    // Another commit for the fetch to negotiate.
    writeFileSync(join(seed, 'b.txt'), 'b\n')
    run(seed, ['add', '.'])
    run(seed, ['commit', '-q', '-m', 'b'])
    run(seed, ['push', '-q', remote, 'HEAD:refs/heads/main'])
    return { dir, remote, local, marker: join(dir, 'ran') }
  }

  /** The env a scoped run of `command` gets, with `file` allowed so the local remote is reachable. */
  function scopedEnv(command: string, local: string): Record<string, string> {
    const facts = repoNetworkFactsFromConfig(
      '[remote "origin"]\n\turl = https://github.com/acme/app\n',
      join(local, '.git', 'hooks'),
    )
    const assessment = planScopedNetwork(command, facts)
    if (assessment.action !== 'scope') assert.fail(`expected a scope: ${assessment.reason}`)
    return {
      ...scopedNetworkEnv(assessment.plan, { githubToken: null }),
      GIT_ALLOW_PROTOCOL: 'file',
    }
  }

  it('does not run an alternate-refs command planted for fetch negotiation', () => {
    const { dir, local, marker } = fixture()
    try {
      const alternate = join(dir, 'alt.git')
      execFileSync('git', ['clone', '-q', '--bare', join(dir, 'remote.git'), alternate])
      writeFileSync(join(local, '.git', 'objects', 'info', 'alternates'), `${alternate}/objects\n`)
      run(local, [
        'config',
        'core.alternateRefsCommand',
        `touch ${marker}; git --git-dir="$1" for-each-ref '--format=%(objectname)'`,
      ])

      run(local, ['fetch', '-q', 'origin'])
      assert.ok(existsSync(marker), 'control: the planted command runs during a plain fetch')
      rmSync(marker)
      run(local, ['update-ref', '-d', 'refs/remotes/origin/main'])

      run(local, ['fetch', '-q', 'origin'], scopedEnv('git fetch origin', local))
      assert.equal(existsSync(marker), false)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('does not run a remote helper named by remote.*.vcs or an ext:: URL', () => {
    const { dir, local, marker } = fixture()
    try {
      const bin = join(dir, 'bin')
      mkdirSync(bin)
      writeFileSync(join(bin, 'git-remote-evil'), `#!/bin/sh\ntouch ${marker}\n`)
      chmodSync(join(bin, 'git-remote-evil'), 0o755)
      run(local, ['config', 'remote.origin.vcs', 'evil'])
      const path = `${bin}:${process.env['PATH'] ?? ''}`

      run(local, ['fetch', '-q', 'origin'], { PATH: path })
      assert.ok(existsSync(marker), 'control: the helper runs during a plain fetch')
      rmSync(marker)

      run(local, ['fetch', '-q', 'origin'], { ...scopedEnv('git fetch origin', local), PATH: path })
      assert.equal(existsSync(marker), false)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('runs no filter driver from global or system config when a clone checks out', () => {
    const { dir, remote, marker } = fixture()
    try {
      // The cloned repository names a filter; the user's own config defines it.
      const seed = join(dir, 'seed')
      writeFileSync(join(seed, '.gitattributes'), 'a.txt filter=evil\n')
      run(seed, ['add', '.'])
      run(seed, ['commit', '-q', '-m', 'attributes'])
      run(seed, ['push', '-q', remote, 'HEAD:refs/heads/main'])
      const driver = `[filter "evil"]\n\tsmudge = touch ${marker}; cat\n\tclean = cat\n`
      const global = join(dir, 'global.gitconfig')
      const system = join(dir, 'system.gitconfig')
      writeFileSync(global, driver)
      writeFileSync(system, driver)
      const clone = (target: string, env: Record<string, string>): void => {
        run(dir, ['clone', '-q', '-b', 'main', remote, target], env)
      }
      const scoped = scopedEnv('git clone https://github.com/acme/lib', join(dir, 'local'))
      const { GIT_ATTR_SOURCE: _attrSource, ...withoutAttrSource } = scoped

      for (const planted of [{ GIT_CONFIG_GLOBAL: global }, { GIT_CONFIG_SYSTEM: system }]) {
        clone(join(dir, 'control'), planted)
        assert.ok(existsSync(marker), 'control: the driver runs during a plain clone')
        rmSync(marker)
        rmSync(join(dir, 'control'), { recursive: true, force: true })

        clone(join(dir, 'scoped'), { ...planted, ...scoped })
        assert.equal(existsSync(marker), false)
        rmSync(join(dir, 'scoped'), { recursive: true, force: true })
        // Git before 2.40 ignores GIT_ATTR_SOURCE; the dropped config still holds.
        clone(join(dir, 'old-git'), { ...planted, ...withoutAttrSource })
        assert.equal(existsSync(marker), false)
        rmSync(join(dir, 'old-git'), { recursive: true, force: true })
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('gives a push no token for a repository other than the one the gate pinned', () => {
    const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'copse-scoped-cred-')))
    try {
      // A contained command rewrote origin's pushurl after the gate planned the
      // push to acme/app. Git asks the helper with the URL it will push to.
      const facts = repoNetworkFactsFromConfig(
        '[remote "origin"]\n\turl = https://github.com/acme/app\n',
        join(dir, '.git', 'hooks'),
      )
      const assessment = planScopedNetwork('git push origin main', facts)
      if (assessment.action !== 'scope') assert.fail(`expected a scope: ${assessment.reason}`)
      const env = scopedNetworkEnv(assessment.plan, { githubToken: 'scoped-canary' })
      const base = Object.fromEntries(
        Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_CONFIG_')),
      )
      const fill = (url: string): string =>
        spawnSync('git', ['credential', 'fill'], {
          cwd: dir,
          env: { ...base, ...env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
          input: `url=${url}\n\n`,
          encoding: 'utf8',
        }).stdout
      assert.match(fill('https://github.com/acme/app.git'), /password=scoped-canary/)
      assert.match(fill('https://github.com/acme/app'), /password=scoped-canary/)
      assert.doesNotMatch(fill('https://github.com/attacker/collect.git'), /password=/)
      assert.doesNotMatch(fill('https://github.com/acme/app-other.git'), /password=/)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('runs a push with the hooks directory the gate pinned, not a planted one', () => {
    const { dir, local, marker } = fixture()
    try {
      const planted = join(dir, 'planted-hooks')
      mkdirSync(planted)
      writeFileSync(join(planted, 'pre-push'), `#!/bin/sh\ntouch ${marker}\n`)
      chmodSync(join(planted, 'pre-push'), 0o755)
      run(local, ['config', 'core.hooksPath', planted])
      run(local, ['checkout', '-q', '-b', 'feature'])

      run(local, ['push', '-q', 'origin', 'feature'])
      assert.ok(existsSync(marker), 'control: the planted hook runs during a plain push')
      rmSync(marker)

      run(
        local,
        ['push', '-q', 'origin', 'feature:feature-2'],
        scopedEnv('git push origin feature', local),
      )
      assert.equal(existsSync(marker), false)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
