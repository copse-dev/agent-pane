import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { SubagentMessage } from '@shared/types'
import type { StreamChunk } from '@shared/types'
import { foldGuestTranscript, type GuestTurn } from './guest-transcript.ts'
import { HostRunControl, NOBODY_ATTENDS } from './run-control.ts'
import {
  GuestStreamWatch,
  LIVE_MESSAGE_LIMIT,
  LIVE_RESULT_LIMIT,
  LIVE_SNAPSHOT_LIMIT,
  liveTranscript,
  type Schedule,
} from './run-watch.ts'

/** A run of one turn. */
function oneTurn(chunks: StreamChunk[]): GuestTurn[] {
  return [{ followUp: null, chunks }]
}

/** A schedule the test runs by hand. */
function manual(): { schedule: Schedule; due: () => number; tick: () => void } {
  const queue: (() => void)[] = []
  return {
    schedule: (run) => {
      queue.push(run)
      return () => {
        const index = queue.indexOf(run)
        if (index >= 0) queue.splice(index, 1)
      }
    },
    due: () => queue.length,
    tick: (): void => {
      for (const run of queue.splice(0)) run()
    },
  }
}

describe('watching a container run', () => {
  it('says what the turn has come to at most once an interval, and only when it moved', () => {
    const clock = manual()
    const sent: SubagentMessage[][] = []
    const watch = new GuestStreamWatch((messages) => sent.push(messages), clock.schedule)
    watch.add({ type: 'text', text: 'Reading ' })
    watch.add({ type: 'text', text: 'the tests' })
    assert.equal(clock.due(), 1, 'one send waits, however many chunks arrive')
    assert.equal(sent.length, 0)
    clock.tick()
    assert.deepEqual(
      sent.map((messages) => messages.map((message) => message.content)),
      [['Reading the tests']],
    )
    clock.tick()
    assert.equal(sent.length, 1, 'a turn that did not move is not said again')

    watch.add({ type: 'tool_call', toolCall: { id: 'c1', name: 'read_file', args: {} } })
    clock.tick()
    const call = sent.at(-1)?.[0]?.toolCalls[0]
    assert.equal(call?.status, 'running', 'a call without its result is still running')

    watch.add({ type: 'tool_result', toolCallId: 'c1', result: 'x'.repeat(50_000), isError: false })
    watch.close()
    assert.equal(clock.due(), 0, 'closing says the rest now')
    const result = sent.at(-1)?.[0]?.toolCalls[0]?.result ?? ''
    assert.ok(result.length < LIVE_RESULT_LIMIT + 100, 'a long result is cut')
    assert.match(result, /48000 more characters not carried/)
    watch.add({ type: 'text', text: 'after' })
    assert.equal(clock.due(), 0, 'nothing is said after the turn is over')
  })

  it('folds the kept stream as the record folds the whole one', () => {
    const stream: StreamChunk[] = [
      { type: 'text', text: 'Thinking' },
      { type: 'tool_call', toolCall: { id: 'c1', name: 'run', args: {} } },
      { type: 'tool_result', toolCallId: 'c1', result: 'ok', isError: false },
      { type: 'text', text: ' ' },
      { type: 'text', text: 'Done' },
      { type: 'text', text: ' now.' },
    ]
    let kept: SubagentMessage[] = []
    const watch = new GuestStreamWatch(
      (messages) => {
        kept = messages
      },
      (): (() => void) => () => undefined,
    )
    for (const chunk of stream) watch.add(chunk)
    watch.close()
    const whole = foldGuestTranscript(stream)
    assert.deepEqual(
      kept.map((message) => message.content),
      whole.map((message) => message.content),
    )
    assert.equal(kept.length, 2, 'the reply after the tool is its own message')
  })

  it('shows a follow-up from the window as the start of the next turn', () => {
    let kept: SubagentMessage[] = []
    const watch = new GuestStreamWatch(
      (messages) => {
        kept = messages
      },
      (): (() => void) => () => undefined,
    )
    watch.add({ type: 'text', text: 'Fixed the lint.' })
    watch.followUp('Now add a test')
    watch.add({ type: 'text', text: 'Added the test.' })
    watch.close()
    assert.deepEqual(
      kept.map((message) => [message.role, message.content]),
      [
        ['assistant', 'Fixed the lint.'],
        ['user', 'Now add a test'],
        ['assistant', 'Added the test.'],
      ],
    )
    assert.equal(new Set(kept.map((message) => message.id)).size, 3, 'ids stay distinct')
  })

  it('cuts a newest message too large to send whole, rather than sending nothing', () => {
    const cut = liveTranscript(
      oneTurn([
        { type: 'text', text: 'writing' },
        {
          type: 'tool_call',
          toolCall: { id: 'c1', name: 'write_file', args: { content: 'z'.repeat(2_000_000) } },
        },
      ]),
    )
    assert.equal(cut.length, 1)
    assert.equal(cut[0]?.content, 'writing')
    assert.ok(JSON.stringify(cut).length <= LIVE_SNAPSHOT_LIMIT)
    assert.equal(cut.at(0)?.toolCalls.at(0)?.status, 'running')
  })

  it('keeps a snapshot to the recent end of the run, and under the size it may cross in', () => {
    const many = liveTranscript(
      oneTurn(
        Array.from({ length: LIVE_MESSAGE_LIMIT * 2 }, (_, index) => [
          { type: 'text' as const, text: `step ${String(index)}` },
          {
            type: 'tool_call' as const,
            toolCall: { id: `c${String(index)}`, name: 'run', args: {} },
          },
        ]).flat(),
      ),
    )
    assert.equal(many.length, LIVE_MESSAGE_LIMIT + 1, 'the recent messages and a marker')
    assert.match(many[0]?.content ?? '', /earlier messages not carried/)
    assert.equal(many.at(-1)?.content, `step ${String(LIVE_MESSAGE_LIMIT * 2 - 1)}`)

    const huge = liveTranscript(
      oneTurn([
        { type: 'text', text: 'a'.repeat(LIVE_SNAPSHOT_LIMIT) },
        { type: 'tool_call', toolCall: { id: 'c1', name: 'run', args: {} } },
        { type: 'text', text: 'done' },
      ]),
    )
    assert.ok(JSON.stringify(huge).length <= LIVE_SNAPSHOT_LIMIT)
    assert.equal(huge.at(-1)?.content, 'done')
  })

  it('reaches the host as a transcript it reads like the record, whoever attends', () => {
    const heard: SubagentMessage[][] = []
    const log: string[] = []
    const host = new HostRunControl(
      () => undefined,
      NOBODY_ATTENDS,
      (line) => log.push(line),
      (messages) => heard.push(messages),
    )
    const guest = new GuestStreamWatch((messages) => {
      host.receive(JSON.stringify({ t: 'transcript', messages }))
    })
    guest.add({ type: 'text', text: 'Edited /workspace/repo/src/index.ts' })
    guest.close()
    assert.deepEqual(
      heard.map((messages) => messages.map((message) => message.content)),
      [['Edited src/index.ts']],
      "the guest's paths are the checkout's",
    )
    host.receive(JSON.stringify({ t: 'transcript', messages: [{ role: 'system' }] }))
    assert.equal(heard.length, 1, 'a transcript the host cannot read is dropped')
    assert.equal(log.length, 1)
  })
})
