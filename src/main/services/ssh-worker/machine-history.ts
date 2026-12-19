import { IMAGE_DETAILS } from '@copse/llm/wire-types.ts'
import { memberOf } from '@shared/member-of.ts'
import type { LLMMessage, ToolCallContent, ToolResult, UserContent } from '@shared/types'
import { safeJsonParse } from '@shared/safe-json.ts'
import { isRecord } from '@shared/unknown-value.ts'
import { agentHistoryExists, clearAgentHistory, rewriteAgentHistory } from '../thread-store.ts'

/**
 * A thread's provider history as it comes back from a Copse machine (R10),
 * without its hidden entries (`docs/plans/harness-worker-roadmap.md`, R10,
 * "What the laptop takes back").
 *
 * While a thread is on a machine, R3's mirror copies the machine's
 * `agent-history.json` here as it is. The machine wrote it, so entries the
 * transcript has no place for would reach the next local turn unseen: opaque
 * `provider_state` (an encrypted compaction item stands in for everything
 * before it), `system` and `developer` messages (this computer writes its own
 * at each turn), a role no version of Copse writes, or a field a message does
 * not have. Only user, assistant and tool messages are kept, each rebuilt from
 * its own fields, and a tool result only for a tool call kept before it.
 * Anything else is dropped, so an unknown entry fails closed.
 *
 * This drops hidden kinds of entry, not hidden text: the text of the messages
 * kept is the machine's own, which is no more checked against the transcript
 * than the transcript the machine wrote is.
 *
 * SSH hosts keep R3's trust rule for now; only a machine's history is stripped.
 */

const isImageDetail = memberOf(IMAGE_DETAILS)

function visibleUserContent(content: unknown): UserContent | null {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return null
  const parts: Exclude<UserContent, string> = []
  for (const part of content) {
    if (!isRecord(part)) continue
    if (part['type'] === 'text' && typeof part['text'] === 'string')
      parts.push({ type: 'text', text: part['text'] })
    else if (part['type'] === 'image' && typeof part['dataUrl'] === 'string') {
      const detail = part['detail']
      parts.push(
        isImageDetail(detail)
          ? { type: 'image', dataUrl: part['dataUrl'], detail }
          : { type: 'image', dataUrl: part['dataUrl'] },
      )
    }
  }
  return parts.length === 0 ? null : parts
}

function visibleToolCalls(content: unknown[]): ToolCallContent[] {
  return content.flatMap((call) =>
    isRecord(call) && typeof call['id'] === 'string' && typeof call['name'] === 'string'
      ? [{ id: call['id'], name: call['name'], args: call['args'] }]
      : [],
  )
}

function visibleToolResults(results: unknown): ToolResult[] {
  if (!Array.isArray(results)) return []
  return results.flatMap((result) =>
    isRecord(result) &&
    typeof result['toolCallId'] === 'string' &&
    typeof result['result'] === 'string'
      ? [{ toolCallId: result['toolCallId'], result: result['result'] }]
      : [],
  )
}

/** One history entry as the transcript shows it, or null when it shows none of it. */
function visibleMessage(entry: unknown): LLMMessage | null {
  if (!isRecord(entry)) return null
  switch (entry['role']) {
    case 'user': {
      const content = visibleUserContent(entry['content'])
      return content === null ? null : { role: 'user', content }
    }
    case 'assistant': {
      const content = entry['content']
      if (typeof content === 'string') return { role: 'assistant', content }
      if (!Array.isArray(content)) return null
      const calls = visibleToolCalls(content)
      return calls.length === 0 ? null : { role: 'assistant', content: calls }
    }
    case 'tool': {
      const toolResults = visibleToolResults(entry['toolResults'])
      return toolResults.length === 0 ? null : { role: 'tool', toolResults }
    }
    default:
      // provider_state, system, developer, and any role this build does not know.
      return null
  }
}

/**
 * The user, assistant and tool messages of a machine's provider history, with
 * nothing but their own fields; a tool result whose call was not kept before
 * it is dropped too.
 */
export function visibleMachineHistory(messages: readonly unknown[]): LLMMessage[] {
  const calls = new Set<string>()
  return messages.flatMap((entry): LLMMessage[] => {
    const visible = visibleMessage(entry)
    if (visible === null) return []
    if (visible.role === 'assistant' && Array.isArray(visible.content))
      for (const call of visible.content) calls.add(call.id)
    if (visible.role !== 'tool') return [visible]
    const toolResults = visible.toolResults.filter((result) => calls.has(result.toolCallId))
    return toolResults.length === 0 ? [] : [{ role: 'tool', toolResults }]
  })
}

/**
 * `agent-history.json` as a machine wrote it, with only what
 * {@link visibleMachineHistory} keeps, in the layout the store writes; null
 * when it is not a history this build reads.
 */
export function visibleMachineHistoryFile(data: Buffer): Buffer | null {
  const parsed = safeJsonParse(data.toString('utf8'))
  if (!isRecord(parsed) || parsed['v'] !== 1 || !Array.isArray(parsed['messages'])) return null
  const messages = visibleMachineHistory(parsed['messages'])
  return Buffer.from(`${JSON.stringify({ v: 1, messages })}\n`)
}

let historyStripped: ((projectId: string, threadId: string) => void) | null = null

/**
 * What to tell when a thread's provider history was stripped on disk: main
 * drops its cached copy (`AgentDispatcher.forgetHistory`), or the next turn
 * here would run on, and save back, the history as the machine wrote it.
 */
export function onMachineHistoryStripped(
  listener: ((projectId: string, threadId: string) => void) | null,
): void {
  historyStripped = listener
}

/** Tell that the thread's history on disk was stripped, or may have been. */
export function machineHistoryStripped(projectId: string, threadId: string): void {
  historyStripped?.(projectId, threadId)
}

/**
 * Drop the hidden entries from a thread's provider history as it came back
 * from a machine; nothing for a thread with none. When it cannot
 * be rewritten it is removed, and the next turn rebuilds it from the
 * transcript (`history-recovery.ts`); throws only when it can be neither.
 * Either way, any copy cached in main is dropped.
 */
export async function dropHiddenMachineHistory(projectId: string, threadId: string): Promise<void> {
  try {
    await rewriteAgentHistory(projectId, threadId, visibleMachineHistory)
  } catch (error) {
    await clearAgentHistory(projectId, threadId)
    if (await agentHistoryExists(projectId, threadId))
      throw new Error('Copse could not strip the history that came back from the machine', {
        cause: error,
      })
  } finally {
    machineHistoryStripped(projectId, threadId)
  }
}
