import { isDeepStrictEqual } from 'node:util'
import { createKeyedSerialQueue } from '@copse/std/keyed-serial-queue.ts'
import { z } from 'zod'
import type { SettingsSnapshot, SettingsUpdate } from '@shared/settings-contract.ts'
import {
  RENDERER_WRITABLE_SETTING_SCHEMAS,
  isSecretSettingKey,
  securitySettingsSchema,
} from './settings-writable.ts'
import { confirmSettingsWrite, trustedAcpAgentsWrite } from './high-risk-settings.ts'
import {
  getSettingSchema,
  MAIN_ONLY_SETTING_SCHEMAS,
  registeredSettingKeys,
} from './settings-schema.ts'
import { commitSettingsIfCurrent, getRegisteredSetting, setSettings } from './settings.ts'

export const settingsUpdateSchema = z
  .strictObject(RENDERER_WRITABLE_SETTING_SCHEMAS)
  .omit({
    trustedSshHosts: true,
    trustedPackageRegistries: true,
    productionTargets: true,
    // This one desktop preference uses settings:set. Keep the closed, versioned
    // settings:update payload compatible with existing peers.
    protectedConfirmationsEnabled: true,
  })
  .extend({
    roleAssignments: RENDERER_WRITABLE_SETTING_SCHEMAS.roleModels,
  })
  .partial()
  .refine(
    (values) => values.roleModels === undefined || values.roleAssignments === undefined,
    'Use either a complete role map or an assignment patch',
  )

export function getSettingsSnapshot(): SettingsSnapshot {
  // The schema registry is the readable allowlist; never enumerate the store,
  // which contains encrypted credentials and other private host state.
  const values: Record<string, unknown> = {}
  for (const key of registeredSettingKeys()) {
    if (isSecretSettingKey(key)) continue
    const value = getRegisteredSetting(key)
    if (value !== undefined) values[key] = value
  }
  return settingsSnapshotSchema.parse(values)
}

const settingsSnapshotSchema = z
  .strictObject({ ...RENDERER_WRITABLE_SETTING_SCHEMAS, ...MAIN_ONLY_SETTING_SCHEMAS })
  .partial()

export async function updateSettings(raw: unknown): Promise<SettingsUpdate> {
  const changes = settingsUpdateSchema.parse(raw)
  const { roleAssignments, ...values } = changes
  await setSettings(values, roleAssignments)
  return changes
}

export const settingsPreferencesIntentSchema = z.strictObject({
  ordinary: settingsUpdateSchema,
  // The form reviews SSH trust together with its other edits. Leave the
  // independent settings:update and settings:set-security contracts intact.
  security: securitySettingsSchema
    .extend({ trustedSshHosts: RENDERER_WRITABLE_SETTING_SCHEMAS.trustedSshHosts })
    .partial()
    .strict(),
})

// Avoid showing a stale duplicate from another Save while the first is still
// open. This is not a storage queue and must never join shutdown write draining.
const preferenceReviews = createKeyedSerialQueue<string>()
const MAX_PENDING_PREFERENCE_SAVES = 8
let pendingPreferenceSaves = 0

/** Stage and approve outside the write queue; bind that answer to the queued write. */
export async function saveSettingsPreferences(
  raw: unknown,
  ask: Parameters<typeof confirmSettingsWrite>[2],
  afterCommit?: (submittedKeys: ReadonlySet<string>) => Promise<void>,
): Promise<ReadonlySet<string> | null> {
  const { ordinary, security } = settingsPreferencesIntentSchema.parse(raw)
  if (pendingPreferenceSaves >= MAX_PENDING_PREFERENCE_SAVES)
    throw new Error('Too many Settings saves are already pending.')
  pendingPreferenceSaves += 1
  try {
    return await preferenceReviews.run('settings-form', async () => {
      const { roleAssignments, ...ordinaryValues } = ordinary
      for (let attempt = 0; attempt < 3; attempt += 1) {
        const intended: Record<string, unknown> = Object.fromEntries(
          Object.entries({ ...ordinaryValues, ...security }).filter(
            ([, value]) => value !== undefined,
          ),
        )
        const keys = [...Object.keys(intended), ...(roleAssignments ? ['roleModels'] : [])]
        const expected = new Map(keys.map((key) => [key, getRegisteredSetting(key)]))
        const current = (key: string): unknown => expected.get(key)
        if (roleAssignments) {
          const currentRoles = RENDERER_WRITABLE_SETTING_SCHEMAS.roleModels.parse(
            current('roleModels') ?? {},
          )
          intended['roleModels'] = { ...currentRoles, ...roleAssignments }
        }
        if (ordinary.registeredAcpAgents !== undefined)
          intended['registeredAcpAgents'] = trustedAcpAgentsWrite(
            ordinary.registeredAcpAgents,
            current,
          )
        const values: Record<string, unknown> = {}
        for (const [key, value] of Object.entries(intended)) {
          const schema = getSettingSchema(key)
          if (!schema) throw new Error(`Unregistered setting: ${key}`)
          const canonical = schema.parse(value)
          if (!isDeepStrictEqual(current(key), canonical)) values[key] = canonical
        }
        if (!(await confirmSettingsWrite(values, current, ask))) return null
        if (await commitSettingsIfCurrent(values, expected)) {
          // Retry the requested effects even for an idempotent save, in case
          // persistence succeeded previously but a post-commit effect failed.
          if (afterCommit) await afterCommit(new Set(keys))
          return new Set(Object.keys(values))
        }
      }
      throw new Error('Settings changed during review. Review the latest values and save again.')
    })
  } finally {
    pendingPreferenceSaves -= 1
  }
}
