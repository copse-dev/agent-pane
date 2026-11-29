import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { chooseAutoMergeStrategy, repositoryMergeSupport } from './merge-strategy.ts'

describe('chooseAutoMergeStrategy', () => {
  it('prefers squash → merge → rebase', () => {
    assert.equal(chooseAutoMergeStrategy({ squash: true, merge: true, rebase: true }), 'squash')
    assert.equal(chooseAutoMergeStrategy({ squash: false, merge: true, rebase: true }), 'merge')
    assert.equal(chooseAutoMergeStrategy({ squash: false, merge: false, rebase: true }), 'rebase')
  })

  it('returns null when the repo permits no merge method', () => {
    assert.equal(chooseAutoMergeStrategy({ squash: false, merge: false, rebase: false }), null)
  })

  it('optimistically defaults to squash when the config is unknown', () => {
    assert.equal(chooseAutoMergeStrategy({}), 'squash')
  })
})

describe('repository merge capabilities', () => {
  const supported = {
    allow_squash_merge: true,
    allow_auto_merge: true,
    permissions: { push: true },
  }
  it('requires explicit support and write access, including for auto-merge', () => {
    assert.deepEqual(repositoryMergeSupport(supported), {
      merge: true,
      autoMerge: true,
      strategy: 'squash',
    })
    assert.deepEqual(repositoryMergeSupport({ ...supported, allow_auto_merge: false }), {
      merge: true,
      autoMerge: false,
      strategy: 'squash',
    })
    for (const value of [
      null,
      {},
      { ...supported, permissions: { push: false } },
      { ...supported, archived: true },
      { ...supported, disabled: true },
      { ...supported, allow_squash_merge: false },
    ]) {
      const support = repositoryMergeSupport(value)
      assert.equal(support.merge, false)
      assert.equal(support.autoMerge, false)
    }
  })
  it('selects an explicitly permitted fallback method', () => {
    assert.equal(
      repositoryMergeSupport({ ...supported, allow_squash_merge: false, allow_merge_commit: true })
        .strategy,
      'merge',
    )
    assert.equal(
      repositoryMergeSupport({ ...supported, allow_squash_merge: false, allow_rebase_merge: true })
        .strategy,
      'rebase',
    )
  })
})
