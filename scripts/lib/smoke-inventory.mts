import { z } from 'zod'
import { decodeWithSchema, safeJsonParse } from './safe-json.mts'

const inventorySchema = z.object({
  version: z.literal(1),
  areas: z.array(
    z.object({
      prefix: z.string().min(1),
      smoke: z.array(z.string()).nullable(),
      // Added only for changes in this area, unlike the always-on shadow smoke.
      affectedSmoke: z.array(z.string()).optional(),
      evidence: z.record(z.string(), z.string()).optional(),
    }),
  ),
})

export function parseSmokeInventory(text: string): z.infer<typeof inventorySchema> {
  const inventory = safeJsonParse(text, decodeWithSchema(inventorySchema))
  if (!inventory) throw new Error('Invalid smoke inventory')
  return inventory
}
