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
}
