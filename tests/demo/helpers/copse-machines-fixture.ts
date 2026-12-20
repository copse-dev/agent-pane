import { createFakeApi } from '../../../src/renderer/fake-api.test-support.ts'
import { createCopseMachinesSection } from '../../../src/renderer/views/setup/copse-machines-section.ts'
import type {
  CopseMachineRefusal,
  CopseMachineResult,
  CopseMachineView,
  CopseMachinesView,
} from '@shared/copse-machines.ts'
import { el, qsRequired } from '../../../src/renderer/dom/helpers.ts'

/**
 * Settings → Machines → Copse machines with one running machine whose gateway
 * refused a package registry (an allowlist refusal, which can be allowed) and
 * a name that resolves to a private address (which cannot). Allow and Remove
 * change the row the way the main process would after the native prompt.
 */
const api = createFakeApi()
const machine: CopseMachineView = {
  id: 'a1b2c3d4e5f6',
  provider: 'docker',
  createdAt: Date.now() - 42 * 60_000,
  sshPort: 40123,
  hostId: 'copse-machine-a1b2c3d4e5f6',
  state: 'running',
  egressRules: ['github.com:443', 'api.github.com:443', '*.githubusercontent.com:443'],
  worker: 'running',
  gateway: 'running',
}
let refusals: CopseMachineRefusal[] = [
  {
    target: 'registry.npmjs.org:443',
    reason: "not on this machine's allowlist",
    at: '2026-12-06T10:02:00.000Z',
  },
  {
    target: 'intranet.example:443',
    reason: 'resolves to a private or local address',
    at: '2026-12-06T10:01:00.000Z',
  },
]
api.copseMachines.view = async (): Promise<CopseMachinesView> => ({
  enabled: true,
  docker: true,
  machines: [structuredClone(machine)],
  orphans: [],
  scaleway: null,
})
api.copseMachines.refusals = async (): Promise<CopseMachineRefusal[]> => structuredClone(refusals)
api.copseMachines.allow = async (_id, rule): Promise<CopseMachineResult> => {
  machine.egressRules = [...machine.egressRules, rule]
  refusals = refusals.filter((refusal) => refusal.target !== rule)
  return { ok: true }
}
api.copseMachines.disallow = async (_id, rule): Promise<CopseMachineResult> => {
  machine.egressRules = machine.egressRules.filter((entry) => entry !== rule)
  return { ok: true }
}

const section = createCopseMachinesSection(api)
qsRequired(document, '#app').append(el('div', { class: 'settings-content' }, section.root))
void section.refresh()
