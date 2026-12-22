import { join } from 'node:path'
import type { Message, Thread } from '../../../src/shared/types/index.ts'
import { copseUserDataDir } from '../../../src/main/services/storage/copse-paths.ts'
import { writeE2eEnv } from './e2e-env.ts'
import { makeE2eScratchDir } from './scratch-dir.ts'
import { installE2eProfileCleanup } from './profile-cleanup.ts'
import { seedStableWorkspace, writeSeedConfig, writeSettings } from './seed-config.ts'

// This module is loaded only after WDIO has installed the disposable profile paths.
const PROJECTS = 3
export const THREADS = 80
const START = 1_730_000_000_000
const MODEL = 'claude-sonnet-4-6'
export const PIXEL =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='

export const FIRST_PROJECT = 'workspace-0'
export const OLD_THREAD = 'workspace-0-task-0'
export const SEARCH_TERM = 'kingfisher'
export const SEARCH_REQUEST = 'Summarise the kingfisher migration.'
export const RECENT_THREAD = FIRST_PROJECT + '-task-' + String(THREADS - 1)

export function profileTrace(boot: number): string {
  return join(copseUserDataDir(), 'startup-' + String(boot) + '.jsonl')
}

function makeThread(project: string, index: number): Thread {
  const id = project + '-task-' + String(index)
  const createdAt = START + index * 86_400_000
  const messages = Array.from({ length: index === 1 ? 480 : 24 }, (_, n): Message => {
    const question = n % 2 === 0
    const content = question
      ? 'Review the release checklist for ' + id
      : 'The next step is to verify the pending release tasks against the project notes. '.repeat(
          28,
        )
    return {
      id: id + '-message-' + String(n),
      role: question ? 'user' : 'assistant',
      content: id === OLD_THREAD && n === 20 ? SEARCH_REQUEST : content,
      ...(n === 0 ? { images: [PIXEL] } : {}),
      toolCalls: [],
      createdAt: createdAt + n * 1_000,
    }
  })
  return {
    id,
    title: 'Release checklist ' + String(index),
    status: 'idle',
    model: MODEL,
    messages,
    usage: { inputTokens: 4_000, outputTokens: 2_400 },
    worktreeChoice: 'shared',
    createdAt,
    updatedAt: createdAt + messages.length * 1_000,
  }
}

function makeFiles(): Record<string, string> {
  const files: Record<string, string> = { '.gitignore': '.generated-*/\n' }
  for (let i = 0; i < 3_000; i++) {
    files['src/team-' + String(i % 30) + '/notes/' + String(i) + '.md'] = 'Project notes\n'
  }
  for (let i = 0; i < 300; i++) {
    files['.generated-' + String(i) + '/build/out/log.txt'] = 'Temporary output\n'
  }
  return files
}

export function seedAgedProfile(): void {
  const root = makeE2eScratchDir('.copse-aged-')
  installE2eProfileCleanup(root)
  const threads: Record<string, Thread[]> = {}
  const projects = Array.from({ length: PROJECTS }, (_, index) => {
    const id = 'workspace-' + String(index)
    const path = seedStableWorkspace({
      root: join(root, id),
      files: index === 0 ? makeFiles() : {},
    })
    threads['threads:' + id] = Array.from({ length: THREADS }, (_, i) => makeThread(id, i))
    return { id, name: 'Project ' + String(index), path }
  })
  // #1219 retired the legacy migration. A separate stress run can still exercise
  // the cost of loading a stale config without asserting a migration that no
  // supported release performs. The default measures the current disk layout.
  const stale = process.env['COPSE_AGED_STALE_CONFIG'] === '1'
  writeSeedConfig({
    projects,
    activeProjectId: FIRST_PROJECT,
    expandedProjectId: FIRST_PROJECT,
    activeThreadId: RECENT_THREAD,
    ...threads,
    ...(stale ? { 'llm-history:old': [{ role: 'user', content: 'notes '.repeat(524_288) }] } : {}),
  })
  writeSettings({ model: MODEL, subagentsEnabled: false })
  writeE2eEnv({ COPSE_PERF: '1', COPSE_PERF_OUT: profileTrace(1) })
}
