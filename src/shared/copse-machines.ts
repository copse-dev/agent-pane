/**
 * The key-store prefix Copse machines keep their cloud secrets under. The
 * generic key IPC and custom model providers refuse it, so neither a page nor a
 * provider slug can read, replace or delete those secrets.
 */
export const COPSE_MACHINES_KEY_PREFIX = 'copse-machines-'

/** Scaleway's zones a Copse machine can start in. */
export const SCALEWAY_MACHINE_ZONES = [
  'fr-par-1',
  'fr-par-2',
  'fr-par-3',
  'nl-ams-1',
  'nl-ams-2',
  'nl-ams-3',
  'pl-waw-1',
  'pl-waw-2',
  'pl-waw-3',
  'it-mil-1',
] as const

/** What Settings shows of Copse machines (`docs/plans/harness-worker-roadmap.md`, R8). */
export interface CopseMachineView {
  id: string
  provider: 'docker' | 'scaleway'
  /** A Scaleway machine's VM: where it is, its size, and its price when it started. */
  scaleway?:
    | {
        zone?: string | undefined
        address?: string | undefined
        commercialType?: string | undefined
        /** Euros an hour. */
        hourlyPrice?: number | null | undefined
        serverId?: string | undefined
        ipId?: string | undefined
        securityGroupId?: string | undefined
        /** The Scaleway project it was made in. */
        projectId?: string | undefined
        /** A failed start whose parts Copse has deleted; until then its server may bill. */
        cleaned?: boolean | undefined
      }
    | undefined
  createdAt: number
  sshPort: number
  hostId: string
  state: 'starting' | 'running' | 'stopped' | 'failed'
  error?: string | undefined
  egressRules: string[]
  /**
   * The machine stops itself after this long with nothing connected or written.
   * Optional so the view stays compatible with renderers from before limits.
   */
  idleMinutes?: number | undefined
  /**
   * It stops at this time (epoch ms) and cannot be started again; its work
   * stays on it until it is torn down. 0 or absent for a machine made before limits.
   */
  endsAt?: number | undefined
  /** Each container's state as the engine reports it, or null when it is gone or unknown. */
  worker: string | null
  gateway: string | null
}

export interface CopseMachinesView {
  enabled: boolean
  /** Whether a Docker daemon answered. */
  docker: boolean
  machines: CopseMachineView[]
  /** Machines this profile made that Copse no longer has a record of. */
  orphans: string[]
  /** The Scaleway project, zone and size saved, and whether a secret key is kept; null when none. */
  scaleway: (CopseScalewaySettings & { hasSecretKey: boolean }) | null
  /**
   * Whether threads can move to a machine in this run of Copse (R10): it needs
   * background turns and turns on hosts, which start at launch. Absent from an
   * older main.
   */
  threadsMove?: boolean
}

export interface CopseScalewaySettings {
  projectId: string
  zone: string
  commercialType: string
}

/** `notice`: something the user should know about a change that went through. */
export type CopseMachineResult = { ok: true; notice?: string } | { ok: false; error: string }

export interface CopseMachinesClient {
  view(): Promise<CopseMachinesView>
  start(provider?: 'docker' | 'scaleway'): Promise<CopseMachineResult>
  /** Save the Scaleway project, zone and size; the secret key too when one is given. */
  setScaleway(settings: CopseScalewaySettings, secretKey?: string): Promise<CopseMachineResult>
  stop(id: string): Promise<CopseMachineResult>
  resume(id: string): Promise<CopseMachineResult>
  teardown(id: string): Promise<CopseMachineResult>
  /**
   * Remove a Scaleway machine Copse cannot reach or see from this computer
   * only, once the user is told what to delete in Scaleway's console.
   */
  forget(id: string): Promise<CopseMachineResult>
  /** What the machine's gateway refused lately, newest first, one per destination. */
  refusals(id: string): Promise<CopseMachineRefusal[]>
  allow(id: string, rule: string): Promise<CopseMachineResult>
  disallow(id: string, rule: string): Promise<CopseMachineResult>
  /** Threads of projects on this computer that live on a Copse machine now (R10). */
  threadPlacements(): Promise<CopseThreadPlacement[]>
  /**
   * Move a thread to the machine behind this SSH host, at a turn boundary. The
   * first move to each machine asks natively; `declined` when the user says no.
   */
  moveThread(projectId: string, threadId: string, hostId: string): Promise<CopseMachineResult>
  /** Bring a thread back to this computer; nothing to do for one that is here. */
  bringThreadBack(projectId: string, threadId: string): Promise<CopseMachineResult>
  /**
   * Forget where a thread was placed, without reaching its machine, keeping
   * this computer's copy up to its last copy back. Asks natively.
   */
  letThreadGo(projectId: string, threadId: string): Promise<CopseMachineResult>
  /**
   * What happened to threads while nobody watched (a machine torn down,
   * swept, or near its end time), each once: taking them clears them.
   */
  takeThreadNotices(): Promise<CopseThreadNotice[]>
  /** Hear when a thread starts or stops moving: where threads are may have changed. */
  onThreadsChanged(callback: () => void): () => void
}

/** What a notice main kept for a thread says, naming the thread. */
export function threadNoticeText(notice: CopseThreadNotice): string {
  return notice.title === null || notice.title === ''
    ? notice.text
    : `“${notice.title}”: ${notice.text}`
}

/** Something that happened to a thread on a machine that the window has not shown yet. */
export interface CopseThreadNotice {
  projectId: string
  threadId: string
  /** The thread's title, or null when it has none here. */
  title: string | null
  text: string
}

export interface CopseThreadPlacement {
  projectId: string
  threadId: string
  /** The machine's SSH host. */
  hostId: string
  placedAt: number
  /** A move back started and has not finished; nothing runs the thread until it does. */
  comingBack: boolean
  /**
   * The machine as Copse last recorded it; null when Copse has no such
   * machine any more. Absent from an older main.
   */
  machine?: { id: string; state: CopseMachineView['state'] } | null
  /** A move, move back or let-go of the thread runs or waits in main now. */
  handing: boolean
}

export interface CopseMachineRefusal {
  /** `host:port` as the worker asked for it. */
  target: string
  reason: string
  at: string
}
