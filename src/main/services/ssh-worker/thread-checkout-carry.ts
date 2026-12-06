import { mkdtempSync, rmSync } from 'node:fs'
import { readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  internalGit,
  internalGitBundleCreate,
  internalGitRaw,
} from '../security/internal-git-exec.ts'
import { createSnapshotCommit } from '../container-runtime/thread-container.ts'

/**
 * A placed thread's checkout, carried to its machine and back
 * (`docs/plans/harness-worker-roadmap.md`, R10 step 2). The machine has no
 * clone and may not reach the repository, so the checkout travels as a git
 * bundle, as a container run's does: in, the branch with a snapshot of what
 * was uncommitted; out, the machine's commits and what it left uncommitted.
 *
 * While the thread is away its folder here is set aside: what was
 * uncommitted is kept under a ref and the folder returns to its HEAD, so
 * nothing here moves apart from the copy there. Coming back, the branch
 * moves on to the machine's commits (they follow on from it, since nothing
 * here moved) and the machine's uncommitted changes are laid over them.
 * Only plumbing runs here: no hooks, no filters' programs, no stash.
 */

/** What went to the machine, kept with the placement for the way back. */
export interface CarriedCheckout {
  /** The folder here the thread works in. */
  workspace: string
  branch: string
  /** HEAD here when it moved: the machine's commits are picked from here. */
  base: string
  /** HEAD plus what was uncommitted, or `base` when nothing was. */
  snapshot: string
  /** What was uncommitted here, set aside while the thread is away, or null when nothing was. */
  setAside: string | null
}

/** A carry Copse would not make, with a sentence for the user. */
export class CheckoutCarryRefused extends Error {
  override name = 'CheckoutCarryRefused'
}

const SHA = /^[a-f0-9]{40}$/
const BRANCH = /^(?!-)[\w./-]{1,200}$/
const CARRY_IN_REF = 'refs/copse/carry-in/'
const CARRY_OUT_REF = 'refs/copse/runs/'
const IDENTITY = { name: 'Copse', email: 'copse@copse.invalid' }

function git(cwd: string, args: string[]): Promise<string> {
  return internalGit(cwd, args)
}

/** The branch the folder is on; throws for a detached checkout. */
async function currentBranch(workspace: string): Promise<string> {
  const branch = await git(workspace, ['symbolic-ref', '--quiet', '--short', 'HEAD']).catch(
    () => '',
  )
  if (!BRANCH.test(branch))
    throw new CheckoutCarryRefused('The thread’s checkout is not on a branch, so it cannot move.')
  return branch
}

/**
 * Bundle the folder's branch with a snapshot of what is uncommitted, for the
 * machine. Nothing here changes yet.
 */
export async function packCheckout(
  workspace: string,
  threadId: string,
): Promise<{ bundle: Buffer; carried: Omit<CarriedCheckout, 'setAside'> }> {
  const branch = await currentBranch(workspace)
  const base = await git(workspace, ['rev-parse', '--verify', 'HEAD^{commit}'])
  const snapshot = await createSnapshotCommit(workspace)
  const ref = `${CARRY_IN_REF}${threadId}`
  const dir = mkdtempSync(join(tmpdir(), 'copse-carry-'))
  try {
    await git(workspace, ['update-ref', ref, snapshot.sha])
    const path = join(dir, 'in.bundle')
    await internalGitBundleCreate(workspace, path, [ref])
    return {
      bundle: await readFile(path),
      carried: { workspace, branch, base, snapshot: snapshot.sha },
    }
  } finally {
    await git(workspace, ['update-ref', '-d', ref]).catch(() => undefined)
    rmSync(dir, { recursive: true, force: true })
  }
}

const SET_ASIDE_REF = 'refs/copse/set-aside/'

/** Files git does not track and does not ignore, relative to the folder. */
async function untrackedFiles(workspace: string): Promise<string[]> {
  const listed = await internalGitRaw(workspace, [
    'ls-files',
    '--others',
    '--exclude-standard',
    '-z',
  ])
  return listed.split('\0').filter((path) => path !== '')
}

/**
 * Put what is uncommitted here aside while the thread is away: keep the
 * snapshot under a ref, and return the folder to its HEAD. Resolves what was
 * set aside, or null when nothing was.
 */
export async function setAsideChanges(
  carried: Pick<CarriedCheckout, 'workspace' | 'base' | 'snapshot'>,
  threadId: string,
): Promise<string | null> {
  const { workspace, base, snapshot } = carried
  if (snapshot === base) return null
  await git(workspace, ['update-ref', `${SET_ASIDE_REF}${threadId}`, snapshot])
  await git(workspace, ['read-tree', '--reset', '-u', 'HEAD'])
  for (const path of await untrackedFiles(workspace))
    await rm(join(workspace, path), { force: true })
  return snapshot
}

/** Undo {@link setAsideChanges}: a move that did not happen leaves the folder as it was. */
export async function restoreSetAside(
  workspace: string,
  threadId: string,
  setAside: string | null,
): Promise<void> {
  if (setAside === null) return
  await git(workspace, ['read-tree', '--reset', '-u', setAside])
  await git(workspace, ['read-tree', 'HEAD'])
  await git(workspace, ['update-ref', '-d', `${SET_ASIDE_REF}${threadId}`])
}

/**
 * When the machine a thread was on is gone, put back what was set aside here,
 * provided the folder is still as the thread left it; otherwise keep it under
 * its ref. Resolves whether it was put back.
 */
export async function restoreSetAsideIfUnchanged(
  carried: CarriedCheckout,
  threadId: string,
): Promise<boolean> {
  const { workspace, base, branch } = carried
  const unchanged =
    (await git(workspace, ['status', '--porcelain'])) === '' &&
    (await currentBranch(workspace).catch(() => '')) === branch &&
    (await git(workspace, ['rev-parse', 'HEAD'])) === base
  if (!unchanged) return false
  await restoreSetAside(workspace, threadId, carried.setAside)
  return true
}

/**
 * Take the machine's bundle back: move the branch here on to the machine's
 * commits, then lay what it left uncommitted over them. What was set aside
 * here went to the machine with the thread, so its ref is dropped. Throws,
 * changing nothing here, when the folder here changed meanwhile.
 */
export async function adoptMachineCheckout(
  carried: CarriedCheckout,
  threadId: string,
  bundle: Buffer,
): Promise<{ applied: string[] }> {
  const { workspace, base, branch } = carried
  if ((await git(workspace, ['status', '--porcelain'])) !== '')
    throw new CheckoutCarryRefused(
      'The thread’s folder on this computer changed while the thread was away. Commit or stash those changes, then bring it back.',
    )
  if ((await currentBranch(workspace)) !== branch)
    throw new CheckoutCarryRefused(
      `Switch the thread’s folder back to ${branch}, then bring it back.`,
    )
  if ((await git(workspace, ['rev-parse', 'HEAD'])) !== base)
    throw new CheckoutCarryRefused(
      `${branch} moved on this computer while the thread was away. Move those commits off it, then bring the thread back.`,
    )
  const dir = mkdtempSync(join(tmpdir(), 'copse-carry-'))
  const head = `${CARRY_OUT_REF}${threadId}`
  const dirty = `${head}-uncommitted`
  try {
    const path = join(dir, 'out.bundle')
    await writeFile(path, bundle)
    await git(workspace, [
      'fetch',
      '--no-tags',
      '--force',
      path,
      `refs/copse/carry-out/head:${head}`,
      `refs/copse/carry-out/uncommitted:${dirty}`,
    ])
    const machineHead = await git(workspace, ['rev-parse', '--verify', `${head}^{commit}`])
    const ahead = await internalGitRaw(workspace, [
      'merge-base',
      '--is-ancestor',
      base,
      machineHead,
    ])
      .then(() => true)
      .catch(() => false)
    if (!ahead)
      throw new CheckoutCarryRefused(
        `The machine’s ${branch} does not follow on from this computer’s, so it was kept as ${head}.`,
      )
    const log = await git(workspace, [
      'log',
      '--reverse',
      '--format=%h %s',
      `${base}..${machineHead}`,
    ])
    // A fast-forward in plumbing: the branch, then the folder (clean, as checked
    // above) to the machine's working tree, then the index back to the branch.
    await git(workspace, ['update-ref', `refs/heads/${branch}`, machineHead, base])
    try {
      await git(workspace, ['read-tree', '--reset', '-u', dirty])
    } catch (error) {
      await git(workspace, ['update-ref', `refs/heads/${branch}`, base, machineHead])
      await git(workspace, ['read-tree', '--reset', '-u', 'HEAD']).catch(() => undefined)
      throw error
    }
    await git(workspace, ['read-tree', 'HEAD'])
    await git(workspace, ['update-ref', '-d', `${SET_ASIDE_REF}${threadId}`]).catch(() => undefined)
    await git(workspace, ['update-ref', '-d', head]).catch(() => undefined)
    await git(workspace, ['update-ref', '-d', dirty]).catch(() => undefined)
    return { applied: log === '' ? [] : log.split('\n') }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

// ---------------------------------------------------------------------------
// On the machine: scripts run with the worker's Node, which calls its git.
// ---------------------------------------------------------------------------

const MACHINE_GIT_JS = `
const { execFileSync } = require('child_process')
const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 * 1024 * 1024 }).trim()
`

/**
 * Make the thread's checkout there from the bundle on stdin: the branch at
 * the base, with the snapshot's changes uncommitted on top, as they were here.
 */
const UNPACK_CHECKOUT_JS = `
const fs = require('fs'), path = require('path')
${MACHINE_GIT_JS}
const [root, branch, base, snapshot] = process.argv.slice(1)
const chunks = []
process.stdin.on('data', (chunk) => chunks.push(chunk))
process.stdin.on('end', () => {
  const bundle = path.join(root, '..', path.basename(root) + '.in.bundle')
  try {
    fs.writeFileSync(bundle, Buffer.from(Buffer.concat(chunks).toString('latin1'), 'base64'), { mode: 0o600 })
    if (!fs.existsSync(path.join(root, '.git'))) git(root, 'init', '-q')
    git(root, 'fetch', '-q', '--no-tags', '--force', bundle, '${CARRY_IN_REF}*:${CARRY_IN_REF}*')
    git(root, 'checkout', '-q', '-f', '-B', branch, base)
    git(root, 'clean', '-q', '-f', '-d')
    if (snapshot !== base) {
      git(root, 'read-tree', '-m', '-u', 'HEAD', snapshot)
      git(root, 'reset', '-q')
    }
    try { git(root, 'config', 'user.email') } catch {
      git(root, 'config', 'user.name', '${IDENTITY.name}')
      git(root, 'config', 'user.email', '${IDENTITY.email}')
    }
  } catch (error) {
    console.error(String((error && error.stderr) || (error && error.message) || error))
    process.exitCode = 4
  } finally {
    fs.rmSync(bundle, { force: true })
  }
})
`

/**
 * Print the machine's checkout as a bundle in base64: its branch, and a
 * commit of what it left uncommitted, without moving its HEAD.
 */
const PACK_CHECKOUT_JS = `
const fs = require('fs'), os = require('os'), path = require('path')
${MACHINE_GIT_JS}
const [root] = process.argv.slice(1)
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'copse-carry-'))
try {
  const head = git(root, 'rev-parse', '--verify', 'HEAD^{commit}')
  const index = { ...process.env, GIT_INDEX_FILE: path.join(dir, 'index') }
  const run = (...args) => require('child_process').execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', env: index }).trim()
  run('read-tree', head)
  run('add', '-A')
  const tree = run('write-tree')
  const uncommitted = git(root, '-c', 'user.name=${IDENTITY.name}', '-c', 'user.email=${IDENTITY.email}', 'commit-tree', tree, '-p', head, '-m', 'copse: uncommitted on the machine')
  git(root, 'update-ref', 'refs/copse/carry-out/head', head)
  git(root, 'update-ref', 'refs/copse/carry-out/uncommitted', uncommitted)
  const bundle = path.join(dir, 'out.bundle')
  // The whole history: the base may be all the machine's branch has, and a ref at an
  // excluded commit would be left out of the bundle.
  git(root, 'bundle', 'create', '-q', bundle, 'refs/copse/carry-out/head', 'refs/copse/carry-out/uncommitted')
  const text = fs.readFileSync(bundle).toString('base64')
  process.stdout.write(text + '\\nend ' + text.length + '\\n')
} catch (error) {
  console.error(String((error && error.stderr) || (error && error.message) || error))
  process.exitCode = 4
} finally {
  fs.rmSync(dir, { recursive: true, force: true })
}
`

function checkedArgs(carried: Pick<CarriedCheckout, 'branch' | 'base' | 'snapshot'>): void {
  if (!BRANCH.test(carried.branch) || !SHA.test(carried.base) || !SHA.test(carried.snapshot))
    throw new Error('The carried checkout is malformed.')
}

export function unpackCheckoutArgv(
  execPath: string,
  root: string,
  carried: Pick<CarriedCheckout, 'branch' | 'base' | 'snapshot'>,
): string[] {
  checkedArgs(carried)
  return [execPath, '-e', UNPACK_CHECKOUT_JS, root, carried.branch, carried.base, carried.snapshot]
}

export function packCheckoutArgv(execPath: string, root: string): string[] {
  return [execPath, '-e', PACK_CHECKOUT_JS, root]
}

/** The bundle {@link packCheckoutArgv} printed; throws for one cut short. */
export function readPackedCheckout(stdout: string): Buffer {
  const out = stdout.trim()
  const cut = out.lastIndexOf('\nend ')
  const text = cut < 0 ? '' : out.slice(0, cut)
  if (cut < 0 || out.slice(cut + 5) !== String(text.length))
    throw new Error('The machine’s checkout did not come back whole.')
  return Buffer.from(text, 'base64')
}
