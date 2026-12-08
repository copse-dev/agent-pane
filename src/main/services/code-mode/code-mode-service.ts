/**
 * Code mode (experimental, off by default): the agent's `run_code` tool runs a
 * TypeScript cell in a container kept for its thread, and the cell calls
 * read-only Copse tools through the host. Turning the setting on is the
 * consent: cells never prompt. The tools a cell calls still pass their own
 * gates (`code-cell-tools.ts`).
 *
 * This module owns the process's one {@link CodeCellPool} and the entry points
 * the rest of the app calls: the setting's sync, a thread's archive or delete,
 * and quit. A turn that runs in the resident turn host calls `run_code` there,
 * and its cells live in the host's own pool: archive, delete and turning the
 * setting off reach that one through {@link setTurnHostCodeCells}.
 */
import { getSetting } from '../storage/settings.ts'
import {
  reachableThreadContainerEngines,
  resolveThreadContainerEngine,
  type ThreadContainerEngine,
} from '../container-runtime/container-engine.ts'
import { listManagedRuntimes, teardownRuntime } from '../container-runtime/thread-container.ts'
import {
  CodeCellContainer,
  DEFAULT_CODE_CELL_LIMITS,
  leftoverCodeCellRuntimes,
  newCodeCellRuntimeId,
} from './code-cell-container.ts'
import { defaultCodeCellRunnerPath, ensureCodeCellImage } from './code-cell-image.ts'
import {
  CODE_CELL_IDLE_MS,
  CODE_CELL_MAX_LEASES,
  CodeCellPool,
  type CodeCellOwner,
} from './code-cell-pool.ts'

export const CODE_MODE_ENABLED_SETTING = 'codeModeEnabled'

export function codeModeEnabled(): boolean {
  return getSetting<boolean>(CODE_MODE_ENABLED_SETTING, false)
}

let engine: Promise<ThreadContainerEngine> | null = null

/** The engine for this app session's code cells, probed once; a failed probe is retried. */
function codeCellEngine(): Promise<ThreadContainerEngine> {
  const current = engine ?? resolveThreadContainerEngine()
  engine = current
  current.catch(() => {
    if (engine === current) engine = null
  })
  return current
}

async function startCodeCellContainer(): Promise<CodeCellContainer> {
  const resolved = await codeCellEngine()
  const image = await ensureCodeCellImage(resolved, { runner: defaultCodeCellRunnerPath() })
  return await CodeCellContainer.start({
    engine: resolved,
    image,
    runtimeId: newCodeCellRuntimeId(),
    ...DEFAULT_CODE_CELL_LIMITS,
  })
}

/**
 * Remove code-cell containers an earlier app session left stopped. Docker
 * removes one that ran (`--rm`), not one created and never started; Apple
 * container keeps a stopped one until it is deleted. A running one is left
 * alone: it may belong to another instance of the app, and one this host lost
 * exits once its link closes, unless a cell that escaped `vm` holds its runner
 * in a native call (`code-cell-worker.ts`). So is a new one, which another
 * process may be about to start (`leftoverCodeCellRuntimes`).
 */
async function sweepCodeCellContainers(): Promise<void> {
  for (const each of await reachableThreadContainerEngines()) {
    for (const runtimeId of leftoverCodeCellRuntimes(await listManagedRuntimes(each), Date.now())) {
      await teardownRuntime(runtimeId, each)
    }
  }
}

let pool: CodeCellPool | null = null

/** The app's line to the profile's turn host (`TurnHostLink`); each call sends and returns. */
export interface TurnHostCodeCellLine {
  discardCodeCells: (owner: CodeCellOwner) => void
  stopCodeCells: () => void
}

let turnHostLine: () => TurnHostCodeCellLine | undefined = () => undefined

/**
 * Where the app finds its line to the turn host, asked at each use: the line
 * attaches after start-up, and may change. Set by the app only.
 */
export function setTurnHostCodeCells(line: () => TurnHostCodeCellLine | undefined): void {
  turnHostLine = line
}

export function getCodeCellPool(): CodeCellPool {
  pool ??= new CodeCellPool({
    start: startCodeCellContainer,
    sweep: sweepCodeCellContainers,
    idleMs: CODE_CELL_IDLE_MS,
    maxLeases: CODE_CELL_MAX_LEASES,
    now: Date.now,
    log: (message): void => {
      console.warn(`[code-mode] ${message}`)
    },
  })
  return pool
}

/**
 * Match the pool to the setting: on keeps a spare container warm, off removes
 * every code-cell container, the turn host's too. Called at start-up and when
 * the setting changes. The host starts its own pool on its first `run_code`.
 */
export async function syncCodeCellPool(): Promise<void> {
  if (codeModeEnabled()) {
    getCodeCellPool().enable()
    return
  }
  turnHostLine()?.stopCodeCells()
  await pool?.disable()
}

/** Remove a thread's container, when it has one, here and in the turn host: on archive and delete. */
export async function discardCodeCellContainer(owner: CodeCellOwner): Promise<void> {
  turnHostLine()?.discardCodeCells(owner)
  await pool?.discard(owner)
}

/**
 * Remove every code-cell container and start no more: on quit. Waits only for
 * containers that are up; one still starting is removed as soon as it is.
 * The turn host's stay with the turns a quit leaves it, and go with a quit
 * that keeps none (`stop-all`) or when the host exits.
 */
export async function stopAllCodeCellContainers(): Promise<void> {
  await pool?.disable()
}

/**
 * Remove every code-cell container if code mode is off. The turn host runs it
 * after reading the profile again: a turn that ran on the profile read before
 * may have started cells after the app said code mode was off.
 */
export async function stopCodeCellsIfOff(): Promise<void> {
  if (!codeModeEnabled()) await pool?.disable()
}
