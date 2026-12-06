/** What Settings shows of Copse machines (`docs/plans/harness-worker-roadmap.md`, R8). */
export interface CopseMachineView {
  id: string
  provider: 'docker'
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
}

export type CopseMachineResult = { ok: true } | { ok: false; error: string }

export interface CopseMachinesClient {
  view(): Promise<CopseMachinesView>
  start(): Promise<CopseMachineResult>
  stop(id: string): Promise<CopseMachineResult>
  resume(id: string): Promise<CopseMachineResult>
  teardown(id: string): Promise<CopseMachineResult>
  /** What the machine's gateway refused lately, newest first, one per destination. */
  refusals(id: string): Promise<CopseMachineRefusal[]>
  allow(id: string, rule: string): Promise<CopseMachineResult>
  disallow(id: string, rule: string): Promise<CopseMachineResult>
}

export interface CopseMachineRefusal {
  /** `host:port` as the worker asked for it. */
  target: string
  reason: string
  at: string
}
