/**
 * Schedules that fire from the turn host while the app is closed
 * (`docs/plans/harness-worker-roadmap.md`, R6 step 2).
 *
 * With `schedulesRunWhileClosed` on, a confirmed quit leaves the profile's host
 * running. The host keeps its own minute clock and, each minute that no app is
 * attached, runs the schedules due, headless, as the app runs one for a project
 * no window shows. An attached app runs them itself, so the host skips those
 * minutes: the two never fire the same minute. A schedule's run records are
 * shared-store writes, which wait for the next app (R6 step 1).
 */

import { readlinkSync } from 'node:fs'
import { hostname } from 'node:os'
import { join } from 'node:path'
import { isPidAlive } from '../exec/subprocess-kill.ts'

/** The setting that keeps schedules running after Copse closes; off by default. */
export const SCHEDULES_RUN_WHILE_CLOSED_SETTING = 'schedulesRunWhileClosed'

const MINUTE_MS = 60_000

export interface HostSchedulesDependencies {
  /** The schedules' runner, started without a window. */
  tick: (scheduledFor: number) => Promise<void>
  /** Whether the setting is on, the Automations plugin enabled, and a schedule enabled. */
  wanted: () => boolean
  /**
   * Whether the app is open, attached or not: an open app runs the schedules
   * itself, so the host leaves those minutes alone.
   */
  appOpen: () => boolean
  /** Read the profile again if an app changed it (its schedules, the setting). */
  refreshProfile: () => Promise<void>
  log: (line: string) => void
  now?: () => number
  /** Run `fire` after `ms`; returns a cancel. Tests replace it. */
  after?: (ms: number, fire: () => void) => () => void
}

function afterTimeout(ms: number, fire: () => void): () => void {
  const timer = setTimeout(fire, ms)
  // The host's idle rule, not this clock, decides when the process ends.
  timer.unref()
  return () => {
    clearTimeout(timer)
  }
}

export class HostSchedules {
  private readonly deps: HostSchedulesDependencies
  private cancel: (() => void) | null = null
  private ticking: Promise<void> = Promise.resolve()

  constructor(deps: HostSchedulesDependencies) {
    this.deps = deps
  }

  /** Start the minute clock. */
  start(): void {
    this.arm()
  }

  /** Whether the schedules keep the host up with no app and no turn. */
  holdsUp(): boolean {
    return this.deps.wanted()
  }

  /** The minute that just started, run now (also what each clock tick does). */
  runMinute(scheduledFor: number): Promise<void> {
    this.ticking = this.ticking.then(async () => {
      if (this.deps.appOpen()) return
      await this.deps.refreshProfile()
      // Checked again after the reread: the app may have turned it off.
      if (this.deps.appOpen() || !this.deps.wanted()) return
      await this.deps.tick(scheduledFor).catch((error: unknown) => {
        this.deps.log(
          `scheduled runs for ${new Date(scheduledFor).toISOString()} failed: ${String(error)}`,
        )
      })
    })
    return this.ticking
  }

  /** Settles once the minute running now, if any, is done. */
  settled(): Promise<void> {
    return this.ticking
  }

  stop(): void {
    this.cancel?.()
    this.cancel = null
  }

  private arm(): void {
    const now = (this.deps.now ?? Date.now)()
    const next = (Math.floor(now / MINUTE_MS) + 1) * MINUTE_MS
    this.cancel = (this.deps.after ?? afterTimeout)(next - now, () => {
      this.arm()
      void this.runMinute(next)
    })
  }
}

/**
 * Whether a Copse app runs on this profile: attached to the host, or holding
 * the profile's single-instance lock (`<profile>/SingletonLock`, a link to
 * `<hostname>-<pid>` on macOS and Linux). An app that never attached still
 * runs its own schedules, so the host must not run them too.
 */
export function copseAppOpen(userDataPath: string, attached: () => boolean): () => boolean {
  return () => {
    if (attached()) return true
    let target: string
    try {
      target = readlinkSync(join(userDataPath, 'SingletonLock'))
    } catch {
      return false
    }
    const dash = target.lastIndexOf('-')
    const pid = Number(target.slice(dash + 1))
    if (dash <= 0 || !Number.isInteger(pid) || pid <= 0) return false
    return target.slice(0, dash) === hostname() && isPidAlive(pid)
  }
}

/** Whether this platform can keep schedules running after Copse closes (not Windows yet). */
export function schedulesCanRunWhileClosed(platform: NodeJS.Platform = process.platform): boolean {
  return platform !== 'win32'
}

/**
 * Save the switch as the user set it. Turning it on asks `confirm` first
 * (main's native dialog), unless it is on already; a Cancel saves nothing. On
 * Windows it cannot be turned on.
 */
export async function setSchedulesRunWhileClosed(
  on: boolean,
  deps: {
    current: unknown
    confirm: () => Promise<boolean>
    save: (on: boolean) => Promise<void>
    platform?: NodeJS.Platform
  },
): Promise<'saved' | 'declined'> {
  if (on && !schedulesCanRunWhileClosed(deps.platform)) return 'declined'
  if (on && deps.current !== true && !(await deps.confirm())) return 'declined'
  await deps.save(on)
  return 'saved'
}

/**
 * Whether a quit the user chose leaves the host running the schedules: the
 * setting is on, the Automations plugin is enabled, and a schedule is. Not on
 * Windows, where no profile lock file shows the host an app that is open
 * without attaching, so both could run the same minute.
 */
export function schedulesRunAfterQuit(state: {
  setting: unknown
  pluginEnabled: boolean
  hasEnabledSchedules: boolean
  platform?: NodeJS.Platform
}): boolean {
  return (
    schedulesCanRunWhileClosed(state.platform) &&
    state.setting === true &&
    state.pluginEnabled &&
    state.hasEnabledSchedules
  )
}
