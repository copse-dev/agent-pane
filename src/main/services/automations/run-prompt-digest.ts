import { createHash } from 'node:crypto'

/**
 * The digest a schedule's run records for its one-use unattended grant: the
 * prompt and model the grant may run, and nothing else.
 */
export function runPromptDigest(prompt: string, model: string): string {
  return createHash('sha256')
    .update(JSON.stringify([prompt, model]))
    .digest('hex')
}
