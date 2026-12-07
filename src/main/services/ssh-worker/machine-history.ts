import { isDeepStrictEqual } from 'node:util'
import { IMAGE_DETAILS } from '@copse/llm/wire-types.ts'
import { memberOf } from '@shared/member-of.ts'
import type { LLMMessage, ToolCallContent, ToolResult, UserContent } from '@shared/types'
import { isRecord } from '@shared/unknown-value.ts'
import {
  agentHistoryExists,
  clearAgentHistory,
  loadAgentHistory,
  saveAgentHistory,
} from '../thread-store.ts'

/**
 * A thread's provider history as it comes back from a Copse machine (R10):
 * only what the transcript shows (`docs/plans/harness-worker-roadmap.md`, R10,
 * "What the laptop takes back").
 *
 * While a thread is on a machine, R3's mirror copies the machine's
 * `agent-history.json` here as it is. The machine wrote it, so anything in it
 * the transcript does not show would reach the next local turn unseen: opaque
 * `provider_state` (an encrypted compaction item stands in for everything
 * before it), `system` and `developer` messages (this computer writes its own
 * at each turn), a role no version of Copse writes, or a field a message does
 * not have. What is kept is rebuilt from the fields each visible message has:
 * a user's prompt, the assistant's text and tool calls, and the tools' results.
 * Anything else is dropped, so an unknown entry fails closed.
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

/** The messages of a machine's provider history that the transcript shows. */
export function visibleMachineHistory(messages: readonly unknown[]): LLMMessage[] {
  return messages.flatMap((entry) => {
    const visible = visibleMessage(entry)
    return visible === null ? [] : [visible]
  })
}

/**
 * Strip what the transcript does not show from a thread's provider history as
 * it came back from a machine; nothing for a thread with none. When it cannot
 * be rewritten it is removed, and the next turn rebuilds it from the
 * transcript (`history-recovery.ts`); throws only when it can be neither.
 */
export async function dropHiddenMachineHistory(projectId: string, threadId: string): Promise<void> {
  try {
    if (!(await agentHistoryExists(projectId, threadId))) return
    const history = await loadAgentHistory(projectId, threadId)
    const visible = visibleMachineHistory(history)
    if (isDeepStrictEqual(visible, history)) return
    await saveAgentHistory(projectId, threadId, visible)
  } catch (error) {
    await clearAgentHistory(projectId, threadId)
    if (await agentHistoryExists(projectId, threadId))
      throw new Error('Copse could not strip the history that came back from the machine', {
        cause: error,
      })
  }
}
