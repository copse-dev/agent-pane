import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, describe, it } from 'node:test'
import {
  adoptMachineCheckout,
  packCheckout,
  packCheckoutArgv,
  readPackedCheckout,
  restoreSetAside,
  restoreSetAsideIfUnchanged,
  setAsideChanges,
  unpackCheckoutArgv,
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

/** A repository on `work` with one commit, an edit and a new file left uncommitted. */
function workspace(): string {
  const dir = temp()
  git(dir, 'init', '-q', '-b', 'work')
  writeFileSync(join(dir, 'a.txt'), 'one\n')
  writeFileSync(join(dir, 'gone.txt'), 'bye\n')
  git(dir, 'add', '-A')
  git(dir, 'commit', '-q', '-m', 'first')
  writeFileSync(join(dir, 'a.txt'), 'one\nedited here\n')
  writeFileSync(join(dir, 'new.txt'), 'untracked here\n')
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

describe('carrying a thread’s checkout to a machine and back', () => {
  it('makes the same checkout there, and brings the machine’s work back', async () => {
    const here = workspace()
    const { bundle, carried: packed } = await packCheckout(here, 't1')
    assert.equal(packed.branch, 'work')
    assert.notEqual(packed.snapshot, packed.base, 'the uncommitted changes are carried')
    const setAside = await setAsideChanges(packed, 't1')
    assert.equal(setAside, packed.snapshot)
    assert.equal(git(here, 'status', '--porcelain'), '', 'the folder here is set aside')
    assert.equal(git(here, 'rev-parse', 'refs/copse/set-aside/t1'), packed.snapshot)
    const carried: CarriedCheckout = { ...packed, setAside }

    // There: the branch at the base, with the changes still uncommitted.
    const root = join(temp(), 'checkout')
    mkdirSync(root)
    onMachine(unpackCheckoutArgv(process.execPath, root, carried), bundle)
    assert.equal(git(root, 'rev-parse', 'HEAD'), carried.base)
    assert.equal(git(root, 'symbolic-ref', '--short', 'HEAD'), 'work')
    assert.equal(readFileSync(join(root, 'a.txt'), 'utf8'), 'one\nedited here\n')
    assert.equal(readFileSync(join(root, 'new.txt'), 'utf8'), 'untracked here\n')
    assert.equal(existsSync(join(root, 'gone.txt')), false)
    assert.notEqual(git(root, 'status', '--porcelain'), '')

    // A turn there commits one change and leaves another uncommitted.
    writeFileSync(join(root, 'machine.txt'), 'committed there\n')
    git(root, 'add', 'machine.txt')
    git(root, 'commit', '-q', '-m', 'from the machine')
    writeFileSync(join(root, 'a.txt'), 'one\nedited here\nand there\n')

    const back = readPackedCheckout(onMachine(packCheckoutArgv(process.execPath, root)))
    const { applied } = await adoptMachineCheckout(carried, 't1', back)
    assert.equal(applied.length, 1)
    assert.match(applied[0] ?? '', /from the machine/)
    assert.equal(git(here, 'log', '-1', '--format=%s'), 'from the machine')
    assert.equal(readFileSync(join(here, 'machine.txt'), 'utf8'), 'committed there\n')
    assert.equal(readFileSync(join(here, 'a.txt'), 'utf8'), 'one\nedited here\nand there\n')
    assert.equal(readFileSync(join(here, 'new.txt'), 'utf8'), 'untracked here\n')
    assert.equal(existsSync(join(here, 'gone.txt')), false)
    assert.equal(git(here, 'status', '--porcelain'), 'M a.txt\n D gone.txt\n?? new.txt')
    assert.equal(
      git(here, 'for-each-ref', 'refs/copse/set-aside', 'refs/copse/carry-out'),
      '',
      'what was set aside went with the thread',
    )
  })

  it('brings back a machine that made no commits', async () => {
    const here = workspace()
    const { bundle, carried: packed } = await packCheckout(here, 't2')
    const carried: CarriedCheckout = { ...packed, setAside: await setAsideChanges(packed, 't2') }
    const root = join(temp(), 'checkout')
    mkdirSync(root)
    onMachine(unpackCheckoutArgv(process.execPath, root, carried), bundle)
    const back = readPackedCheckout(onMachine(packCheckoutArgv(process.execPath, root)))
    assert.deepEqual(await adoptMachineCheckout(carried, 't2', back), { applied: [] })
    assert.equal(readFileSync(join(here, 'a.txt'), 'utf8'), 'one\nedited here\n')
    assert.equal(git(here, 'rev-parse', 'HEAD'), carried.base)
  })

  it('refuses to come back over changes made here meanwhile, changing nothing', async () => {
    const here = workspace()
    const { bundle, carried: packed } = await packCheckout(here, 't3')
    const carried: CarriedCheckout = { ...packed, setAside: await setAsideChanges(packed, 't3') }
    const root = join(temp(), 'checkout')
    mkdirSync(root)
    onMachine(unpackCheckoutArgv(process.execPath, root, carried), bundle)
    const back = readPackedCheckout(onMachine(packCheckoutArgv(process.execPath, root)))
    writeFileSync(join(here, 'a.txt'), 'edited here while away\n')
    await assert.rejects(adoptMachineCheckout(carried, 't3', back), /changed while the thread/)
    assert.equal(readFileSync(join(here, 'a.txt'), 'utf8'), 'edited here while away\n')
    assert.equal(git(here, 'rev-parse', 'refs/copse/set-aside/t3'), carried.snapshot, 'kept')
  })

  it('puts the changes back when a move does not happen', async () => {
    const here = workspace()
    const before = git(here, 'status', '--porcelain')
    const { carried } = await packCheckout(here, 't4')
    const setAside = await setAsideChanges(carried, 't4')
    assert.equal(git(here, 'status', '--porcelain'), '')
    await restoreSetAside(here, 't4', setAside)
    assert.equal(readFileSync(join(here, 'a.txt'), 'utf8'), 'one\nedited here\n')
    assert.equal(readFileSync(join(here, 'new.txt'), 'utf8'), 'untracked here\n')
    assert.equal(git(here, 'status', '--porcelain'), before)
    assert.equal(git(here, 'for-each-ref', 'refs/copse/set-aside'), '')
  })

  it('refuses a detached checkout, and a copy cut short', async () => {
    const here = workspace()
    git(here, 'checkout', '-q', '--detach')
    await assert.rejects(packCheckout(here, 't5'), /not on a branch/)
    assert.throws(() => readPackedCheckout('abcd\nend 9'), /did not come back whole/)
    assert.throws(
      () =>
        unpackCheckoutArgv('node', '/r', { branch: '--upload-pack=x', base: 'a', snapshot: 'b' }),
      /malformed/,
    )
  })

  it('puts the changes back when the machine is gone, unless the folder changed', async () => {
    const here = workspace()
    const { carried: packed } = await packCheckout(here, 't5')
    const carried: CarriedCheckout = { ...packed, setAside: await setAsideChanges(packed, 't5') }
    assert.equal(await restoreSetAsideIfUnchanged(carried, 't5'), true)
    assert.equal(readFileSync(join(here, 'a.txt'), 'utf8'), 'one\nedited here\n')

    const other = workspace()
    const { carried: packed2 } = await packCheckout(other, 't6')
    const kept: CarriedCheckout = { ...packed2, setAside: await setAsideChanges(packed2, 't6') }
    writeFileSync(join(other, 'a.txt'), 'edited while away\n')
    assert.equal(await restoreSetAsideIfUnchanged(kept, 't6'), false)
    assert.equal(readFileSync(join(other, 'a.txt'), 'utf8'), 'edited while away\n')
    assert.equal(git(other, 'rev-parse', 'refs/copse/set-aside/t6'), kept.snapshot)
  })
})
