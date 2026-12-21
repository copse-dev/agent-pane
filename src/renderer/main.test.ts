import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

describe('main layout boot', () => {
  it('syncs files pane visibility when the layout mounts', () => {
    const src = readFileSync(join(process.cwd(), 'src/renderer/main.ts'), 'utf8')
    assert.match(src, /mountFullLayout\(\)[\s\S]*updateFilesPane\(\)/)
    // Selected before the right panel layout and the panes mount, so the pane is
    // visible before any of them reacts to the same state change.
    assert.match(
      src,
      /function mountFullLayout\(\)[^]*?store\.select\(\(s\) => s\.filesPaneOpen, updateFilesPane\)[^]*?mountRightPanelLayout\(store\)/,
    )
  })
})

// The public demo (the landing page's hero) imports this module in ordinary
// browsers, and boot() runs on import. Some of them predate
// Promise.withResolvers (Safari 17.4, Chrome 119, Firefox 121), and the
// renderer build adds no polyfill, so boot would throw before the layout
// mounts. Pinned at the source level, as above.
describe('boot runs in the public demo browsers', () => {
  it('does not call Promise.withResolvers', () => {
    const src = readFileSync(join(process.cwd(), 'src/renderer/main.ts'), 'utf8')
    assert.doesNotMatch(src, /Promise\.withResolvers\s*[(<]/)
  })
})

describe('shortcuts defer to an open dialog', () => {
  const src = readFileSync(join(process.cwd(), 'src/renderer/main.ts'), 'utf8')

  it('leaves closing to the platform outside dialogs and never deletes a thread', () => {
    assert.doesNotMatch(src, /confirmDeleteThread|deleteThreadAfterNativeReview/)
    assert.ok(src.includes("if (meta && e.key === 'w' && isAnyDialogOpen()) e.preventDefault()"))
  })

  it('does not open the find bar underneath a dialog either', () => {
    // The same gate, on the shortcut that used to name four dialogs of seventeen.
    const block = /if \(matchFindInChatShortcut\(e\)\) \{([\s\S]*?)\n {4}\}/.exec(src)?.[1]
    assert.ok(block, 'could not find the find-in-chat handler')
    assert.match(block, /if \(isAnyDialogOpen\(\)\) return/)
  })

  it('lets an open dialog own Escape and Enter', () => {
    const handler = src.slice(src.indexOf('function registerKeyboardShortcuts'))
    const dialogGuard = handler.indexOf('if (isAnyDialogOpen()) return')
    const escapeStop = handler.indexOf("handleStopShortcut?.('Escape', e.target)")
    const enterStop = handler.indexOf("handleStopShortcut?.('Enter', e.target)")
    assert.ok(dialogGuard >= 0, 'the global shortcut handler must defer to dialogs')
    assert.ok(escapeStop >= 0, 'the global Escape stop shortcut must remain present')
    assert.ok(enterStop >= 0, 'the global Enter stop shortcut must remain present')
    assert.ok(dialogGuard < escapeStop, 'dialog guard must run before Escape stop handling')
    assert.ok(dialogGuard < enterStop, 'dialog guard must run before Enter stop handling')
  })
})
