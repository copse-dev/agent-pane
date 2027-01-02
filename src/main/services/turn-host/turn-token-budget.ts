/**
 * The most one turn on another machine may spend on model calls, wherever
 * they are made: by the app for the host (`ssh-turn-hosts.ts`), or by the
 * host itself with a key the user gave it (`host-inference-relay.ts`).
 * Neither stops a host that ignores it; that is what the provider's own
 * spend limit on the host's key is for.
 */
export const TURN_TOKEN_BUDGET = 40_000_000

/** The output a call that names no limit is charged for. */
const UNSTATED_OUTPUT_TOKENS = 64_000

/**
 * What one call is charged: what it sends (messages and tools, at four
 * characters a token) and the most it may get back.
 */
export function callTokens(
  messages: unknown,
  tools: unknown,
  maxOutputTokens: number | undefined,
): number {
  const sent = JSON.stringify(messages).length + JSON.stringify(tools).length
  return Math.ceil(sent / 4) + (maxOutputTokens ?? UNSTATED_OUTPUT_TOKENS)
}
