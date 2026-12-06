import { afterEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { setSetting } from '../storage/settings.ts'
import {
  CODE_MODE_ENABLED_SETTING,
  discardCodeCellContainer,
  setTurnHostCodeCells,
  stopAllCodeCellContainers,
  syncCodeCellPool,
} from './code-mode-service.ts'

describe("the turn host's code cells", () => {
  afterEach(() => {
    setTurnHostCodeCells(null)
  })

  it('are removed on archive or delete and when code mode is turned off, not on quit', async () => {
    const sent: string[] = []
    setTurnHostCodeCells({
      discard: (owner) => {
        sent.push(`discard ${owner.projectId}/${owner.threadId}`)
      },
      stopAll: () => {
        sent.push('stop all')
      },
    })
    await setSetting(CODE_MODE_ENABLED_SETTING, false)
    await discardCodeCellContainer({ projectId: 'p1', threadId: 't1' })
    await syncCodeCellPool()
    // A quit leaves the host's to the turns it keeps (`stop-all` takes them otherwise).
    await stopAllCodeCellContainers()
    assert.deepEqual(sent, ['discard p1/t1', 'stop all'])
  })
})
