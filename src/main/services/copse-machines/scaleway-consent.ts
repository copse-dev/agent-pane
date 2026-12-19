import type { CopseScalewaySettings } from '@shared/copse-machines.ts'
import type { CopseMachines, MachineRecord, ScalewayStartPin } from './machines.ts'
import { SCALEWAY_VOLUME_GB } from './scaleway-machines.ts'

/**
 * What a Copse machine on Scaleway asks natively before it bills the user's
 * account (R8 step 4). The renderer is not trusted (see
 * `docs/plans/renderer-xss-containment.md`), and the main process keeps
 * serving it while a dialog is open, so each answer is pinned to what the
 * dialog showed: a start to the project, zone, size and key it named, and a
 * settings change to the settings it was asked against.
 */

export interface ConsentPrompt {
  title: string
  detail: string
  approveLabel: string
}

export type Ask = (prompt: ConsentPrompt) => Promise<boolean>

function priceText(hourlyPrice: number | null): string {
  return hourlyPrice === null
    ? "at Scaleway's price for that size"
    : `at about €${hourlyPrice.toFixed(3)} an hour`
}

export function scalewayStartPrompt(
  quote: ScalewayStartPin & { hourlyPrice: number | null },
): ConsentPrompt {
  return {
    title: `Start a ${quote.commercialType} in ${quote.zone}?`,
    detail: [
      `It is billed to Scaleway project ${quote.projectId} ${priceText(quote.hourlyPrice)} for the server, plus its IP and ${String(SCALEWAY_VOLUME_GB)} GB volume.`,
      'The machine halts after 4 idle hours or at 24 hours. Copse attempts to stop compute charges and clean up an expired machine only while Copse is open.',
      'If Copse cannot bring back all thread work, it keeps the machine. The disk and IP can still incur charges even after the server powers off. Check the machine in Settings before tearing it down.',
    ].join('\n\n'),
    approveLabel: 'Start',
  }
}

/** Ask to start a Scaleway machine. Returns what was approved, for `start` to be pinned to, or null. */
export async function approveScalewayStart(
  service: Pick<CopseMachines, 'scalewayQuote'>,
  ask: Ask,
): Promise<ScalewayStartPin | null> {
  const quote = await service.scalewayQuote()
  if (!(await ask(scalewayStartPrompt(quote)))) return null
  return {
    projectId: quote.projectId,
    zone: quote.zone,
    commercialType: quote.commercialType,
    keyId: quote.keyId,
  }
}

/**
 * Ask before a settings save changes which account machines bill: a new
 * project or a new secret key. A zone or size change alone is not asked,
 * because every start shows and is pinned to both. After a yes, the save
 * goes ahead only if nothing else changed the settings while the dialog was
 * open.
 */
export async function approveScalewaySettings(
  service: Pick<CopseMachines, 'checkScalewaySettings' | 'scalewayState'>,
  ask: Ask,
  settings: CopseScalewaySettings,
  secretKey: string | undefined,
): Promise<'approved' | 'declined' | 'changed'> {
  const checked = service.checkScalewaySettings(settings, secretKey)
  const before = service.scalewayState()
  const newProject = before.settings?.projectId !== checked.settings.projectId
  const newKey = checked.secretKey !== null && checked.keyId !== before.keyId
  if (!newProject && !newKey) return 'approved'
  const what = newKey ? 'and the secret key you entered' : 'and the secret key already saved'
  const approved = await ask({
    title: `Use Scaleway project ${checked.settings.projectId} for Copse machines?`,
    detail: `Machines you start will be made in this project, ${what}, and billed to its account. Each start still asks first.`,
    approveLabel: 'Use this project',
  })
  if (!approved) return 'declined'
  return JSON.stringify(service.scalewayState()) === JSON.stringify(before) ? 'approved' : 'changed'
}

/** Powering a stopped Scaleway machine back on starts its compute billing again, so it is asked. */
export function scalewayResumePrompt(record: MachineRecord): ConsentPrompt {
  const where = [record.scaleway?.commercialType, record.scaleway?.zone]
    .filter(Boolean)
    .join(' in ')
  const price =
    record.scaleway?.hourlyPrice === undefined ? '' : ` ${priceText(record.scaleway.hourlyPrice)}`
  return {
    title: `Power this Scaleway machine${where ? ` (${where})` : ''} back on?`,
    detail: `Its server is billed again${price} until it stops or Copse deletes it.`,
    approveLabel: 'Power on',
  }
}
