import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { it } from 'node:test'
import ts from 'typescript'

// Track references to the legacy helper and Electron message-box APIs, not
// just calls: importing under an alias or extracting the method still counts.
// File and directory pickers are not confirmations. The crash fallback remains
// native because an app-owned confirmation needs a working renderer.
const nativeNames = new Set(['confirmNativeAction', 'showMessageBox', 'showMessageBoxSync'])
const legacyNativeReferences: Readonly<Record<string, number>> = {
  'src/main/index.ts': 2,
  'src/main/ipc/app-run.ts': 2,
  'src/main/ipc/apple-development-handlers.ts': 2,
  'src/main/ipc/automation-handlers.ts': 4,
  'src/main/ipc/copse-machines-handlers.ts': 2,
  'src/main/ipc/customization-handlers.ts': 2,
  'src/main/ipc/environment-setup-handlers.ts': 2,
  'src/main/ipc/gh-handlers.ts': 8,
  'src/main/ipc/mcp-handlers.ts': 7,
  'src/main/ipc/mobile-handlers.ts': 7,
  'src/main/ipc/plugin-handlers.ts': 5,
  'src/main/ipc/settings-handlers.ts': 5,
  'src/main/ipc/shell-handlers.ts': 2,
  'src/main/ipc/storage-handlers.ts': 2,
  'src/main/ipc/terminal.ts': 2,
  'src/main/ipc/thread-handlers.ts': 4,
  'src/main/ipc/tool-permission-handlers.ts': 3,
  'src/main/ipc/workspace-handlers.ts': 4,
  'src/main/services/native-approval-confirmation.ts': 2,
  'src/main/services/native-human-confirmation.ts': 2,
  'src/main/services/ssh-workspace/ssh-workspace-ipc.ts': 3,
  'src/main/windows/renderer-crash-handling.ts': 1,
  'src/main/windows/web-contents-lockdown.ts': 2,
}

function countNativeReferences(file: string, input: string): number {
  const source = ts.createSourceFile(file, input, ts.ScriptTarget.Latest, true)
  let count = 0
  function visit(node: ts.Node): void {
    // An import can spell the original name and the alias. Count that as one
    // direct reference; normal uses of the unaliased legacy name also count.
    if (ts.isImportSpecifier(node)) {
      if (nativeNames.has((node.propertyName ?? node.name).text)) count += 1
      return
    }
    if (
      (ts.isIdentifier(node) && nativeNames.has(node.text)) ||
      (ts.isStringLiteral(node) &&
        ts.isElementAccessExpression(node.parent) &&
        node.parent.argumentExpression === node &&
        nativeNames.has(node.text))
    ) {
      count += 1
    }
    ts.forEachChild(node, visit)
  }
  visit(source)
  return count
}

it('counts aliased native dialog references but ignores comment prose and file pickers', () => {
  assert.equal(
    countNativeReferences(
      'example.ts',
      `
        import { confirmNativeAction as confirm } from './native-human-confirmation.ts'
        const open = dialog.showMessageBox
        const sync = dialog['showMessageBoxSync']
        // await dialog.showMessageBox(win, opts)
        const explanation = 'showMessageBox'
        dialog.showOpenDialog(win, opts)
        dialog.showSaveDialog(win, opts)
      `,
    ),
    3,
  )
})

it('keeps the remaining native confirmation inventory exact', () => {
  const paths = execFileSync('git', ['ls-files', '-z', '--', 'src/main', 'src/renderer'], {
    encoding: 'utf8',
  }).split('\0')
  const actual = Object.fromEntries(
    paths
      .filter((file) => /\.(?:ts|mts)$/.test(file) && !/\.(?:test|spec|d)\.(?:ts|mts)$/.test(file))
      .map((file) => [file, countNativeReferences(file, readFileSync(file, 'utf8'))] as const)
      .filter(([, count]) => count > 0),
  )
  assert.deepEqual(
    actual,
    legacyNativeReferences,
    'Use a trusted in-app confirmation for Copse decisions, and remove migrated references from this list.',
  )
})
