export interface UxReviewSignal {
  readonly path: string
  readonly line: number
  readonly reason: string
}

const confirmation =
  /\b(?:showMessageBox(?:Sync)?|showConfirmDialog|confirmNativeAction|requestNativeConfirmation|openProtectedPromptReview|reviewProtectedPrompt)\s*\(/
const dialogWindow = /\bnew\s+BrowserWindow\s*\(/
const protectedSend =
  /\b(?:await\s+\S*(?:promptReview|protectedReview|protectedPrompt)\w*\.(?:review|submit)|await\s+(?:review|confirm)\w*(?:Prompt|Send)\s*\()/
const clickThrough =
  /\b(?:acceptProtectedPrompt|confirmProtectedPrompt|dismissProtectedPrompt|approveNativeConfirmation)\s*\(/

function collectFileSignals(path: string, diff: string): UxReviewSignal[] {
  const test = /\.e2e\.[cm]?[jt]s$/.test(path)
  if (!test && !/^(?:src\/(?:main|renderer|preload)\/|packages\/)/.test(path)) return []
  if (!/\.[cm]?[jt]sx?$/.test(path) || /\.(?:test|spec)\./.test(path)) return []
  const before = new Map<string, number>()
  const after: { signal: UxReviewSignal; source: string }[] = []
  let line = 0
  for (const row of diff.split('\n')) {
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)/.exec(row)
    if (hunk) {
      line = Number(hunk[1])
      continue
    }
    if (line === 0) continue
    if (!/^[ +\-]/.test(row)) continue
    const changed = row.slice(1).trim()
    let reason: string | undefined
    if (!/^(?:\/\/|\/\*|\*)/.test(changed)) {
      if (test) {
        if (clickThrough.test(changed)) reason = 'extra end-to-end click-through'
      } else if (dialogWindow.test(changed)) reason = 'new window'
      else if (protectedSend.test(changed)) reason = 'new wait on a protected prompt'
      else if (confirmation.test(changed)) reason = 'new confirmation call'
    }
    if (reason !== undefined) {
      if (row.startsWith('-')) before.set(changed, (before.get(changed) ?? 0) + 1)
      if (row.startsWith('+')) after.push({ signal: { path, line, reason }, source: changed })
    }
    if (!row.startsWith('-')) line++
  }
  return after.flatMap(({ signal, source }) => {
    const matchingRemoval = before.get(source) ?? 0
    if (matchingRemoval === 0) return [signal]
    before.set(source, matchingRemoval - 1)
    return []
  })
}

/** Indicators, not proof of a bug. A click-through must spread to multiple
 * specs to trigger a decision by itself. No source text goes into the status. */
export function uxReviewSignals(
  files: readonly { readonly path: string; readonly text: string }[],
): UxReviewSignal[] {
  const all = files.flatMap(({ path, text }) => collectFileSignals(path, text))
  const clickPaths = new Set(
    all.filter(({ reason }) => reason === 'extra end-to-end click-through').map(({ path }) => path),
  )
  return all.filter(
    ({ reason }) => reason !== 'extra end-to-end click-through' || clickPaths.size >= 3,
  )
}

/** Rank production flow entry points ahead of an alphabetically early schema,
 * doc or test. Keep this a discovery hint, not a statement about reachability. */
export function uxDiffPriority(path: string): number {
  if (/\.(?:test|spec|e2e)\./.test(path)) return 0
  if (!/^src\/(?:main|renderer|preload)\//.test(path)) return 0
  const leaf = path.split('/').at(-1) ?? ''
  if (
    /dialog|confirm|modal|prompt-review|(^|-)protected-prompt|settings-(?:consent|handlers)|message-queue|input-bar|composer|^conversation\.|^app-run\.|^agent-dispatcher\./.test(
      leaf,
    )
  )
    return 2
  return 1
}
