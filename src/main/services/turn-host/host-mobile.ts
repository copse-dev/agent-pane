/**
 * Mobile Companion served from the turn host while the app is closed
 * (`docs/plans/harness-worker-roadmap.md`, R7 step 1).
 *
 * With `mobileConnectedWhileClosed` on and Mobile Companion enabled, a
 * confirmed quit leaves the profile's host running, and the host serves the
 * phones already paired on the same address once the app is gone. When an app
 * opens, the host closes its listener before it tells the app it has attached,
 * and the app starts its own after that, so the two never hold the port at once.
 *
 * Pairing stays in the app: a new phone needs the desktop to approve it, so
 * the host refuses every pairing request.
 */

/** The setting that keeps paired phones connected after Copse closes; off by default. */
export const MOBILE_CONNECTED_WHILE_CLOSED_SETTING = 'mobileConnectedWhileClosed'

/** How often the host looks for an app opening or closing while it wants to serve. */
const CHECK_MS = 2_000
/** After a failed start the host waits this long, doubling each time up to the cap. */
const RETRY_FIRST_MS = 2_000
const RETRY_CAP_MS = 5 * 60_000

/** What the host serves: a listener it can close, which may stop on its own. */
export interface HostMobileServer {
  isRunning(): boolean
  close(): Promise<void>
}

export interface HostMobileDependencies {
  /** Whether the setting is on and Mobile Companion is enabled. */
  wanted: () => boolean
  /** Whether a Copse app is open on the profile, attached or not. */
  appOpen: () => boolean
  /** Read the profile again before serving: the app may have changed the setting. */
  refreshProfile: () => Promise<void>
  /** Start the listener; throws when there is nothing to serve or it cannot bind. */
  serve: () => Promise<HostMobileServer>
  log: (line: string) => void
  /** Run `fire` every `ms`; returns a cancel. Tests replace it. */
  every?: (ms: number, fire: () => void) => () => void
  now?: () => number
}

function everyInterval(ms: number, fire: () => void): () => void {
  const timer = setInterval(fire, ms)
  // The host's idle rule, not this check, decides when the process ends.
  timer.unref()
  return () => {
    clearInterval(timer)
  }
}

export class HostMobile {
  private readonly deps: HostMobileDependencies
  private cancel: (() => void) | null = null
  private server: HostMobileServer | null = null
  /** Every start and close runs after the one before it, so they never overlap. */
  private turn: Promise<void> = Promise.resolve()
  /** Whether the last check found the app open: the profile is reread once it closes. */
  private appWasOpen = true
  /** After a failed start: when to try again, how long the next wait is, and why it failed. */
  private retryAt = 0
  private retryMs = RETRY_FIRST_MS
  private lastFailure: string | null = null

  constructor(deps: HostMobileDependencies) {
    this.deps = deps
  }

  start(): void {
    this.cancel = (this.deps.every ?? everyInterval)(CHECK_MS, () => {
      void this.check()
    })
    void this.check()
  }

  /** Whether the phones keep the host up with no app and no turn. */
  holdsUp(): boolean {
    return this.deps.wanted()
  }

  /** Whether the host is serving phones now. */
  get serving(): boolean {
    return this.server !== null
  }

  /** Serve while no app is open and the user wants it; close otherwise. */
  check(): Promise<void> {
    return this.queue(async () => {
      if (this.deps.appOpen()) {
        this.appOpened()
        await this.closeServer()
        return
      }
      if (this.appWasOpen) {
        // The app just closed (or never attached): it may have changed the setting.
        this.appWasOpen = false
        await this.deps.refreshProfile().catch((error: unknown) => {
          this.deps.log(`could not reread the profile for Mobile Companion: ${String(error)}`)
        })
      }
      // Checked again after the reread, which can take a moment.
      if (this.deps.appOpen() || !this.deps.wanted()) {
        await this.closeServer()
        return
      }
      // A listener that stopped on an error is started again.
      if (this.server?.isRunning() === false) {
        this.server = null
        this.deps.log('Mobile Companion stopped on its own: starting it again')
      }
      if (this.server !== null) return
      const now = (this.deps.now ?? Date.now)()
      if (now < this.retryAt) return
      try {
        this.server = await this.deps.serve()
        this.retryAt = 0
        this.retryMs = RETRY_FIRST_MS
        this.lastFailure = null
        this.deps.log('serving Mobile Companion while Copse is closed')
      } catch (error) {
        // Back off, and log a reason once rather than on every check.
        this.retryAt = now + this.retryMs
        this.retryMs = Math.min(this.retryMs * 2, RETRY_CAP_MS)
        const reason = error instanceof Error ? error.message : String(error)
        if (reason !== this.lastFailure)
          this.deps.log(`could not serve Mobile Companion: ${reason}`)
        this.lastFailure = reason
      }
    })
  }

  /**
   * Close the listener for an app that is attaching; settles once the port is
   * free. The app starts its own listener after the host says it attached.
   */
  handBack(): Promise<void> {
    return this.queue(async () => {
      this.appOpened()
      await this.closeServer()
    })
  }

  /** Stop checking and close the listener. */
  async stop(): Promise<void> {
    this.cancel?.()
    this.cancel = null
    await this.queue(() => this.closeServer())
  }

  /** The next time the app closes, the profile is reread and a start tried at once. */
  private appOpened(): void {
    this.appWasOpen = true
    this.retryAt = 0
    this.retryMs = RETRY_FIRST_MS
    this.lastFailure = null
  }

  private queue(step: () => Promise<void>): Promise<void> {
    this.turn = this.turn.then(step, step)
    return this.turn
  }

  private async closeServer(): Promise<void> {
    const server = this.server
    if (server === null) return
    this.server = null
    await server.close().catch((error: unknown) => {
      this.deps.log(`could not close Mobile Companion: ${String(error)}`)
    })
    this.deps.log('stopped serving Mobile Companion')
  }
}

/** Whether this platform can keep the phones connected after Copse closes (not Windows yet). */
export function mobileCanStayConnectedWhileClosed(
  platform: NodeJS.Platform = process.platform,
): boolean {
  return platform !== 'win32'
}

/**
 * Save the phone switch as the user set it. Turning it on asks `confirm` first
 * (main's native dialog), unless it is on already; a Cancel saves nothing. On
 * Windows, where no host serves the phones, it cannot be turned on.
 */
export async function setMobileConnectedWhileClosed(
  on: boolean,
  deps: {
    current: unknown
    confirm: () => Promise<boolean>
    save: (on: boolean) => Promise<void>
    platform?: NodeJS.Platform
  },
): Promise<'saved' | 'declined'> {
  if (on && !mobileCanStayConnectedWhileClosed(deps.platform)) return 'declined'
  if (on && deps.current !== true && !(await deps.confirm())) return 'declined'
  await deps.save(on)
  return 'saved'
}

/**
 * Whether a quit the user chose leaves the host serving the paired phones:
 * the setting is on and Mobile Companion is enabled. Not on Windows, where no
 * profile lock file shows the host an app that is open without attaching, so
 * both could try to hold the port.
 */
export function mobileServedAfterQuit(state: {
  setting: unknown
  companionEnabled: boolean
  platform?: NodeJS.Platform
}): boolean {
  return (
    mobileCanStayConnectedWhileClosed(state.platform) &&
    state.setting === true &&
    state.companionEnabled
  )
}
