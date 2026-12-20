import { afterEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { setSetting } from '../storage/settings.ts'
import {
  CODE_MODE_ENABLED_SETTING,
  discardCodeCellContainer,
  setTurnHostCodeCells,
  stopAllCodeCellContainers,
  syncCodeCellPool,
  type TurnHostCodeCellLine,
} from './code-mode-service.ts'

describe("the turn host's code cells", () => {
  afterEach(() => {
    setTurnHostCodeCells(() => undefined)
  })

  function line(sent: string[]): TurnHostCodeCellLine {
    return {
      discardCodeCells: (owner): void => {
        sent.push(`discard ${owner.projectId}/${owner.threadId}`)
      },
      stopCodeCells: (): void => {
        sent.push('stop all')
      },
    }
  }

  it('are removed on archive or delete and when code mode is turned off, not on quit', async () => {
    const sent: string[] = []
    const attached = line(sent)
    setTurnHostCodeCells(() => attached)
    await setSetting(CODE_MODE_ENABLED_SETTING, false)
    await discardCodeCellContainer({ projectId: 'p1', threadId: 't1' })
    await syncCodeCellPool()
    // A quit leaves the host's to the turns it keeps (`stop-all` takes them otherwise).
    await stopAllCodeCellContainers()
    assert.deepEqual(sent, ['discard p1/t1', 'stop all'])
  })

  it('go over whichever line is attached when the app asks, if any', async () => {
    const sent: string[] = []
    const attached: { line?: TurnHostCodeCellLine } = {}
    setTurnHostCodeCells(() => attached.line)
    await discardCodeCellContainer({ projectId: 'p1', threadId: 'before' })
    attached.line = line(sent)
    await discardCodeCellContainer({ projectId: 'p1', threadId: 'after' })
    assert.deepEqual(sent, ['discard p1/after'])
  })
})
