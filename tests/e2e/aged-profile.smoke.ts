import { $, browser, expect } from '@wdio/globals'
import assert from 'node:assert/strict'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod'
import { decodeWithSchema, safeJsonParse } from '@copse/std/safe-json.ts'
import { copseUserDataDir } from '../../src/main/services/storage/copse-paths.ts'
import { restoreAgedProfile } from './helpers/aged-restore.ts'
import { writeE2eEnv } from './helpers/e2e-env.ts'
import { setComposerValue, submitComposer } from './helpers/composer.ts'
import { expectAssistantReply, installMockScenario } from './helpers/mock-scenario.ts'
import {
  FIRST_PROJECT,
  THREADS,
  OLD_THREAD,
  RECENT_THREAD,
  SEARCH_REQUEST,
  SEARCH_TERM,
  profileTrace,
} from './helpers/aged-profile.ts'

// Run independently of the normal screenshot shards so the performance readings
// are not diluted by a pristine launch or by a second worker on the same machine.
const bootSpan = z.object({
  name: z.literal('renderer:boot'),
  src: z.literal('renderer'),
  kind: z.literal('span'),
  t: z.number().positive(),
  ms: z.number().nonnegative(),
  detail: z.object({ projects: z.literal(3) }),
})

function readBoot(boot: number): z.infer<typeof bootSpan> | undefined {
  const path = profileTrace(boot)
  if (!existsSync(path)) return undefined
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    if (!line.includes('renderer:boot')) continue
    const entry = safeJsonParse(line, decodeWithSchema(bootSpan))
    if (entry) return entry
  }
  return undefined
}

function budget(key: string): number | undefined {
  const raw = process.env[key]
  if (raw === undefined) return undefined
  const value = Number(raw)
  assert.ok(Number.isFinite(value) && value > 0, key + ' must be positive')
  return value
}

interface Reading {
  phase: string
  metric: string
  mainMiB: number
  largestMiB: number
  largestType: string
  processes: number
}

async function sample(phase: string): Promise<Reading> {
  const { processes, memoryMetric } = await browser.execute(() =>
    window.api.processManager.snapshot(),
  )
  const main = processes.find((row) => row.label === 'Copse main')
  assert.ok(main?.memoryMiB && main.memoryMiB > 0, 'Missing main process measurement')
  const largest = processes.reduce((a, b) => ((b.memoryMiB ?? 0) > (a.memoryMiB ?? 0) ? b : a))
  assert.ok(largest.memoryMiB)
  return {
    phase,
    metric: memoryMetric ?? 'unknown',
    mainMiB: main.memoryMiB,
    largestMiB: largest.memoryMiB,
    largestType: largest.type,
    processes: processes.length,
  }
}

// Sidebar search uses a separate index. The @-picker is the consumer that
// triggers the catalog's lazy rebuild after an interrupted write.
async function checkCatalog(): Promise<void> {
  const hits = await browser.execute((id: string) => window.api.threads.catalog(id), FIRST_PROJECT)
  const project = join(copseUserDataDir(), 'workspace', FIRST_PROJECT)
  const ids = new Set(hits.map((hit) => hit.id))
  assert.equal(ids.size, THREADS)
  assert.ok(ids.has(OLD_THREAD) && ids.has(RECENT_THREAD))
  const old = hits.find((hit) => hit.id === OLD_THREAD)
  assert.equal(old?.spinePath, join(project, OLD_THREAD, 'events.jsonl'))
  const entry = z.object({ id: z.string() })
  const rows = readFileSync(join(project, 'catalog.jsonl'), 'utf8').trim().split('\n')
  assert.equal(rows.length, THREADS)
  for (const line of rows) {
    const row = safeJsonParse(line, decodeWithSchema(entry))
    assert.ok(row && ids.delete(row.id), 'Expected persisted picker entries with no duplicates')
  }
}

async function exercise(boot: 1 | 2 | 3): Promise<{ readyMs: number; largestMiB: number }> {
  const samples: Reading[] = []
  let readyMs: number | undefined
  let complete = false
  const config = join(copseUserDataDir(), 'config.json')
  try {
    await $('.prompt-input').waitForDisplayed({ timeout: 60_000 })
    await browser.waitUntil(() => readBoot(boot) !== undefined, {
      timeout: 30_000,
      timeoutMsg: 'Missing renderer:boot for the three restored projects',
    })
    const span = readBoot(boot)
    assert.ok(span)
    // The preload timestamps a renderer span on completion. Its t is already
    // relative to main's perf:armed. Adding ms would count renderer boot twice.
    readyMs = span.t
    samples.push(await sample('restored'))
    const selected = boot === 1 ? RECENT_THREAD : OLD_THREAD
    await expect($('.chat-row.selected')).toHaveAttribute('data-thread-id', selected)
    if (boot === 1) {
      await expect($('.chat-row[data-thread-id="' + OLD_THREAD + '"]')).not.toExist()
    } else {
      await expectAssistantReply(boot === 2 ? 'First receipt saved.' : 'Second receipt saved.')
    }
    const search = $('.projects-search-input')
    await search.setValue(SEARCH_TERM)
    const old = $('.chat-row[data-thread-id="' + OLD_THREAD + '"]')
    await old.waitForDisplayed({ timeout: 30_000 })
    await old.click()
    await expect($('.messages-list')).toHaveText(expect.stringContaining(SEARCH_REQUEST))
    if (boot === 3) {
      const history = await $('.messages-list').getText()
      for (const receipt of ['First receipt saved.', 'Second receipt saved.']) {
        assert.equal(history.split(receipt).length, 2, 'Expected one restored copy of ' + receipt)
      }
    }
    await checkCatalog()
    samples.push(await sample('searched'))

    const prompt = 'Confirm receipt ' + String(boot) + '.'
    const reply =
      boot === 1
        ? 'First receipt saved.'
        : boot === 2
          ? 'Second receipt saved.'
          : 'Restored receipt saved.'
    const scenario = await installMockScenario(
      { title: 'Worn workspace', turns: [{ user: prompt, responses: [{ text: reply }] }] },
      OLD_THREAD,
    )
    await setComposerValue(prompt)
    await submitComposer()
    await expectAssistantReply(reply)
    await scenario.assertComplete()
    samples.push(await sample('replied'))
    complete = true
    return { readyMs, largestMiB: Math.max(...samples.map((s) => s.largestMiB)) }
  } finally {
    console.log(
      '[aged-profile] ' +
        JSON.stringify({
          boot,
          platform: process.platform,
          arch: process.arch,
          stale: process.env['COPSE_AGED_STALE_CONFIG'] === '1',
          configBytes: existsSync(config) ? statSync(config).size : null,
          readyMs: readyMs ?? null,
          samples,
          complete,
        }),
    )
  }
}

describe('startup on a worn workspace (#994)', function () {
  this.timeout(420_000)

  it('restores and uses a large workspace on first and subsequent launches', async () => {
    const startupBudget = budget('COPSE_AGED_MAX_STARTUP_MS')
    const memoryBudget = budget('COPSE_AGED_MAX_PROCESS_MIB')
    const first = await exercise(1)
    writeE2eEnv({ COPSE_PERF_OUT: profileTrace(2) })
    await browser.reloadSession()
    const second = await exercise(2)
    const results = [first, second]
    if (process.env['COPSE_AGED_RESTORE'] === '1') {
      await restoreAgedProfile()
      results.push(await exercise(3))
    }

    // Emit all observations before checking the runner's calibrated ceilings.
    if (startupBudget !== undefined) {
      const actual = Math.max(...results.map((v) => v.readyMs))
      assert.ok(
        actual <= startupBudget,
        'Restore took ' + String(actual) + ' ms, limit ' + String(startupBudget),
      )
    }
    if (memoryBudget !== undefined) {
      const actual = Math.max(...results.map((v) => v.largestMiB))
      assert.ok(
        actual <= memoryBudget,
        'Process reached ' + String(actual) + ' MiB, limit ' + String(memoryBudget),
      )
    }
  })
})
