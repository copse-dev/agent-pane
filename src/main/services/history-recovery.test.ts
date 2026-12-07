import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import type { Message, Thread } from '@shared/types'
import {
  protectedReviewHistory,
  recoverAgentHistory,
  recoverThreadHistory,
  transcriptBeforePendingTurn,
} from './history-recovery.ts'
import { extendMobilePromptHistory } from './mobile/mobile-prompt-grants.ts'

function userMsg(id: string, content: string): Message {
  return { id, role: 'user', content, toolCalls: [], createdAt: 1 }
}

function assistantMsg(id: string, content: string, toolCalls: Message['toolCalls'] = []): Message {
  return { id, role: 'assistant', content, toolCalls, createdAt: 2 }
}

describe('transcriptBeforePendingTurn', () => {
  it('drops the trailing user message the dispatching turn is about to send', () => {
    const messages = [userMsg('u1', 'first'), assistantMsg('a1', 'answer'), userMsg('u2', 'second')]

    assert.deepEqual(
      transcriptBeforePendingTurn(messages).map((m) => m.id),
      ['u1', 'a1'],
    )
  })

  it('keeps earlier user turns that never got an answer', () => {
    const messages = [userMsg('u1', 'the lost question'), userMsg('u2', 'continue')]

    assert.deepEqual(
      transcriptBeforePendingTurn(messages).map((m) => m.id),
      ['u1'],
    )
  })

  it('keeps a trailing assistant turn', () => {
    const messages = [userMsg('u1', 'ask'), assistantMsg('a1', 'answer')]

    assert.deepEqual(
      transcriptBeforePendingTurn(messages).map((m) => m.id),
      ['u1', 'a1'],
    )
  })

  it('is empty for an empty transcript', () => {
    assert.deepEqual(transcriptBeforePendingTurn([]), [])
  })
})

describe('recoverAgentHistory', () => {
  it('returns nothing for a fresh thread whose only message is the outgoing prompt', () => {
    assert.deepEqual(recoverAgentHistory([userMsg('u1', 'hello')]), [])
  })

  it('rebuilds the turns a dead run failed to commit', () => {
    const history = recoverAgentHistory([
      userMsg('u1', 'Why does reading outside the project not prompt?'),
      assistantMsg('a1', 'Checking', [
        { id: 'tc-1', name: 'read_file', args: { path: 'a.ts' }, status: 'done', result: 'AAA' },
      ]),
      userMsg('u2', 'continue'),
    ])

    assert.deepEqual(history, [
      { role: 'user', content: 'Why does reading outside the project not prompt?' },
      { role: 'assistant', content: 'Checking' },
      {
        role: 'assistant',
        content: [{ id: 'tc-1', name: 'read_file', args: { path: 'a.ts' } }],
      },
      { role: 'tool', toolResults: [{ toolCallId: 'tc-1', result: 'AAA' }] },
    ])
  })
})

describe('recoverThreadHistory', () => {
  function thread(id: string, messages: Message[], sideChat?: Thread['sideChat']): Thread {
    return {
      id,
      title: id,
      status: 'idle',
      messages,
      usage: { inputTokens: 0, outputTokens: 0 },
      createdAt: 1,
      updatedAt: 1,
      ...(sideChat ? { sideChat } : {}),
    }
  }
  const parent = thread('parent', [
    userMsg('u1', 'Where does the login redirect get decided?'),
    assistantMsg('a1', 'In the auth middleware.'),
    userMsg('u2', 'Now add a test.'),
    assistantMsg('a2', 'Added.'),
  ])
  const load = async (id: string): Promise<Thread | null> => (id === parent.id ? parent : null)

  it("gives a side chat's first turn its parent's conversation through the anchor", async () => {
    const side = thread('side', [userMsg('s1', 'Why middleware?')], {
      parentThreadId: 'parent',
      anchorMessageId: 'a1',
    })
    assert.deepEqual(await recoverThreadHistory(side, load), [
      { role: 'user', content: 'Where does the login redirect get decided?' },
      { role: 'assistant', content: 'In the auth middleware.' },
    ])
  })

  it('recovers only its own transcript when the parent is gone, or for a plain thread', async () => {
    const orphan = thread(
      'side',
      [userMsg('s0', 'Hi'), assistantMsg('s1', 'Hello'), userMsg('s2', 'Next')],
      {
        parentThreadId: 'missing',
        anchorMessageId: 'a1',
      },
    )
    const expected = [
      { role: 'user', content: 'Hi' },
      { role: 'assistant', content: 'Hello' },
    ]
    assert.deepEqual(await recoverThreadHistory(orphan, load), expected)
    const { sideChat: _sideChat, ...plain } = orphan
    assert.deepEqual(await recoverThreadHistory(plain, load), expected)
  })

  it('freezes the parent prefix for a protected review of a side chat with an empty sidecar', async () => {
    const side = thread('side', [userMsg('s1', 'Why middleware?')], {
      parentThreadId: 'parent',
      anchorMessageId: 'a1',
    })
    assert.deepEqual(
      await protectedReviewHistory([], side, load),
      await recoverThreadHistory(side, load),
    )
    assert.deepEqual(await protectedReviewHistory([], side, load), [
      { role: 'user', content: 'Where does the login redirect get decided?' },
      { role: 'assistant', content: 'In the auth middleware.' },
    ])
  })

  it('freezes a stored sidecar as it is, and nothing for a missing thread', async () => {
    const stored = [{ role: 'user' as const, content: 'stored' }]
    assert.deepEqual(await protectedReviewHistory(stored, null, load), stored)
    assert.deepEqual(await protectedReviewHistory([], null, load), [])
  })

  it("keeps a rebuilt side chat's parent prefix from phone admission through dispatch", async () => {
    const side = thread(
      'side',
      [userMsg('s1', 'Why middleware?'), assistantMsg('s2', 'Ordering.')],
      {
        parentThreadId: 'parent',
        anchorMessageId: 'a1',
      },
    )
    const admitted = await protectedReviewHistory([], side, load)
    const withPhonePrompt = { ...side, messages: [...side.messages, userMsg('p1', 'And tests?')] }
    const atDispatch = await protectedReviewHistory([], withPhonePrompt, load)
    assert.deepEqual(extendMobilePromptHistory(admitted, atDispatch), [
      { role: 'user', content: 'Where does the login redirect get decided?' },
      { role: 'assistant', content: 'In the auth middleware.' },
      { role: 'user', content: 'Why middleware?' },
      { role: 'assistant', content: 'Ordering.' },
    ])
  })
})
