import { browser } from '@wdio/globals'
import assert from 'node:assert/strict'
import { cpSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { copseDataRoot, copseUserDataDir } from '../../../src/main/services/storage/copse-paths.ts'
import { updateChromeOptions } from './chrome-options.ts'
import { writeE2eEnv } from './e2e-env.ts'
import { installE2eProfileCleanup } from './profile-cleanup.ts'
import { makeE2eScratchDir } from './scratch-dir.ts'
import { FIRST_PROJECT, OLD_THREAD, PIXEL } from './aged-profile.ts'

async function moveSession(root: string, trace?: string): Promise<void> {
  writeE2eEnv({
    COPSE_DIR: root,
    COPSE_PANEL_USER_DATA: root,
    COPSE_WORKSPACE_DIR: join(root, 'workspace'),
    COPSE_WORKTREES_DIR: join(root, 'worktrees'),
    COPSE_PLUGINS_DIR: join(root, 'plugins'),
    COPSE_PERF: trace ? '1' : undefined,
    COPSE_PERF_OUT: trace,
  })
  updateChromeOptions(browser.requestedCapabilities, (options) => ({
    ...options,
    args: [
      ...(options.args ?? []).filter((arg) => !arg.startsWith('--user-data-dir=')),
      '--user-data-dir=' + root,
    ],
  }))
  await browser.reloadSession()
}

function stopped(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return false
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ESRCH') return true
    throw error
  }
}

function checkImage(root: string): void {
  const path = join(
    root,
    'workspace',
    FIRST_PROJECT,
    OLD_THREAD,
    'blobs',
    OLD_THREAD + '-message-0-img-0.dataurl',
  )
  assert.equal(readFileSync(path, 'utf8'), PIXEL)
}

// Keep a blank disposable session while the actual profile is offline. Never
// combine an active SQLite store with a backup from a different point in time.
export async function restoreAgedProfile(): Promise<void> {
  const source = copseDataRoot()
  assert.equal(process.env['COPSE_E2E'], '1')
  assert.equal(copseUserDataDir(), source)
  assert.ok(basename(source).startsWith('.wdio-profile-'))
  const { processes } = await browser.execute(() => window.api.processManager.snapshot())
  const app = processes.find((row) => row.label === 'Copse main')
  assert.ok(app && app.pid > 0)
  const root = makeE2eScratchDir('.copse-recovery-')
  installE2eProfileCleanup(root)
  const idle = join(root, 'idle')
  mkdirSync(idle)
  await moveSession(idle)
  await browser.waitUntil(() => stopped(app.pid), {
    timeout: 20_000,
    timeoutMsg: 'Copse still has the source profile open',
  })

  // The mock profile has only these user stores. Omit browser sessions, caches
  // and OS credentials. The three project repositories stay in place.
  const backup = join(root, 'backup')
  const restored = join(root, 'restored')
  mkdirSync(backup)
  for (const file of ['config.json', 'settings.json', 'workspace']) {
    cpSync(join(source, file), join(backup, file), {
      recursive: true,
      force: false,
      errorOnExist: true,
    })
  }
  checkImage(backup)
  cpSync(backup, restored, { recursive: true, force: false, errorOnExist: true })
  checkImage(restored)
  // Model an interrupted write to a disposable index, never a source event.
  const catalog = join('workspace', FIRST_PROJECT, 'catalog.jsonl')
  const records = readFileSync(join(backup, catalog), 'utf8')
  assert.ok(records.includes(OLD_THREAD))
  writeFileSync(join(restored, catalog), '{"id":')
  await moveSession(restored, join(restored, 'startup-3.jsonl'))
  assert.equal(readFileSync(join(backup, catalog), 'utf8'), records)
}
