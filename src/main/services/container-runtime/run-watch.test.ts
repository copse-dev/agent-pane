import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { SubagentMessage } from '@shared/types'
import type { StreamChunk } from '@shared/types'
import { decodeGuestTranscript, foldGuestTranscript, type GuestTurn } from './guest-transcript.ts'
import { HostRunControl, NOBODY_ATTENDS } from './run-control.ts'
import {
  GuestStreamWatch,
  LIVE_MESSAGE_LIMIT,
  LIVE_RESULT_LIMIT,
  LIVE_CHUNK_LIMIT,
  LIVE_INTERVAL_MS,
  LIVE_SNAPSHOT_LIMIT,
  LIVE_TEXT_KEEP,
  liveTranscript,
  recentChunks,
  type Schedule,
} from './run-watch.ts'

/** A run of one turn. */
function oneTurn(chunks: StreamChunk[]): GuestTurn[] {
  return [{ followUp: null, chunks }]
}

/** One message of a turn, as a guest would send it. */
function said(content: string): SubagentMessage {
  return { id: content, role: 'assistant', content, toolCalls: [] }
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
    watch.flush()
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

  it('keeps only the recent end of a long stream, from a step boundary, without orphaned results', () => {
    const stream: StreamChunk[] = Array.from({ length: LIVE_CHUNK_LIMIT }, (_, index) => [
      {
        type: 'tool_call' as const,
        toolCall: { id: `c${String(index)}`, name: 'run', args: {} },
      },
      {
        type: 'tool_result' as const,
        toolCallId: `c${String(index)}`,
        result: 'ok',
        isError: false,
      },
    ]).flat()
    const kept = recentChunks(stream, 3)
    assert.deepEqual(
      kept.map((chunk) => chunk.type),
      ['tool_call', 'tool_result'],
      'starts at a call, not at the result of one it dropped',
    )
    // Calls whose results come after both: the one left behind loses its result.
    const interleaved: StreamChunk[] = [
      { type: 'tool_call', toolCall: { id: 'a', name: 'run', args: {} } },
      { type: 'tool_call', toolCall: { id: 'b', name: 'run', args: {} } },
      { type: 'tool_result', toolCallId: 'a', result: 'A', isError: false },
      { type: 'tool_result', toolCallId: 'b', result: 'B', isError: false },
    ]
    assert.deepEqual(
      recentChunks(interleaved, 3).map((chunk) =>
        chunk.type === 'tool_call' ? `call ${chunk.toolCall.id}` : chunk.type,
      ),
      ['call b', 'tool_result'],
    )
    assert.equal(recentChunks(interleaved, 3).at(-1)?.type, 'tool_result')

    let last: SubagentMessage[] = []
    const watch = new GuestStreamWatch(
      (messages) => {
        last = messages
      },
      (): (() => void) => () => undefined,
    )
    for (const chunk of stream) watch.add(chunk)
    watch.close()
    const calls = last.flatMap((message) => message.toolCalls.map((call) => call.id))
    assert.equal(calls.at(-1), `c${String(LIVE_CHUNK_LIMIT - 1)}`, 'the recent end is kept')
    assert.ok(!calls.includes('c0'), 'the start is not')
  })

  it('keeps the recent end of one long reply, not all of it', () => {
    let last: SubagentMessage[] = []
    const watch = new GuestStreamWatch(
      (messages) => {
        last = messages
      },
      (): (() => void) => () => undefined,
    )
    for (let index = 0; index < 50; index += 1) {
      watch.add({ type: 'text', text: `${String(index).padStart(2, '0')}${'x'.repeat(9_998)}` })
    }
    watch.close()
    const content = last.at(-1)?.content ?? ''
    assert.ok(content.length <= LIVE_TEXT_KEEP + 100, 'bounded however long the reply')
    assert.match(content, /^… \(\d+ earlier characters not carried\)\n/)
    assert.ok(content.includes('49x'), 'the newest text is shown')
    assert.ok(!content.includes('00x'), 'the oldest is not')
  })

  it('keeps the newest paragraphs of one long message, however its text arrived', () => {
    let last: SubagentMessage[] = []
    const watch = new GuestStreamWatch(
      (messages) => {
        last = messages
      },
      (): (() => void) => () => undefined,
    )
    for (let index = 0; index < 30; index += 1) {
      watch.add({ type: 'text', text: `${String(index).padStart(2, '0')}${'x'.repeat(9_998)}` })
      // Whitespace alone is kept apart, so the fold joins these into one message.
      watch.add({ type: 'text', text: '\n\n' })
    }
    watch.close()
    assert.equal(last.length, 1)
    const content = last.at(0)?.content ?? ''
    assert.ok(content.length <= LIVE_TEXT_KEEP + 2_000, 'bounded')
    assert.ok(content.includes('29x'), 'the newest paragraph is shown')
    assert.ok(!content.includes('00x'), 'the oldest is not')
  })

  it('shows arguments nested too deep as such, on both ends, and never throws into the link', () => {
    let deep: unknown = {}
    for (let depth = 0; depth < 20_000; depth += 1) deep = { a: deep }
    const shown = liveTranscript(
      oneTurn([{ type: 'tool_call', toolCall: { id: 'c1', name: 'run', args: deep } }]),
    )
    assert.equal(shown.at(0)?.toolCalls.at(0)?.args, '(arguments nested too deep to show)')

    const heard: SubagentMessage[][] = []
    const host = new HostRunControl(
      () => undefined,
      NOBODY_ATTENDS,
      () => undefined,
      // As the run host relays it: written out as JSON.
      (messages) => {
        const written: unknown = JSON.parse(JSON.stringify(messages))
        heard.push(decodeGuestTranscript(written) ?? [])
      },
    )
    // As decoded from the link: deeper than the live view carries, though JSON reads it.
    let nested = '{}'
    for (let depth = 0; depth < 5_000; depth += 1) nested = `{"a":${nested}}`
    host.receive(
      `{"t":"transcript","messages":[{"id":"1","role":"assistant","content":"x","toolCalls":[{"id":"c1","name":"run","args":${nested},"status":"running","result":null}]}]}`,
    )
    assert.equal(heard.at(0)?.at(0)?.toolCalls.at(0)?.args, '(arguments nested too deep to show)')
  })

  it("logs a throw on the way to the app instead of letting it out of the link's reader", () => {
    const log: string[] = []
    const host = new HostRunControl(
      () => undefined,
      NOBODY_ATTENDS,
      (line) => log.push(line),
      () => {
        throw new RangeError('could not send')
      },
    )
    assert.doesNotThrow(() => {
      host.receive(JSON.stringify({ t: 'transcript', messages: [said('one')] }))
    })
    assert.match(log.at(-1) ?? '', /could not pass on.*could not send/)
  })

  it("holds the host to the guest's bounds: size, fields and pace", () => {
    const clock = manual()
    let now = 0
    const heard: SubagentMessage[][] = []
    const host = new HostRunControl(
      () => undefined,
      NOBODY_ATTENDS,
      () => undefined,
      (messages) => heard.push(messages),
      { now: (): number => now, schedule: clock.schedule },
    )
    // Far more messages, and far longer ones, than a guest of ours would send.
    const flood = Array.from({ length: 60_000 }, (_, index) => said(String(index)))
    host.receive(JSON.stringify({ t: 'transcript', messages: flood }))
    assert.equal(heard.at(0)?.length, LIVE_MESSAGE_LIMIT + 1, 'only the recent messages')
    host.receive(
      JSON.stringify({
        t: 'transcript',
        messages: [{ ...said('big'), content: 'x'.repeat(3_000_000) }],
      }),
    )
    host.receive(JSON.stringify({ t: 'transcript', messages: [said('newest')] }))
    assert.equal(heard.length, 1, 'snapshots sooner than the interval are held')
    assert.equal(clock.due(), 1, 'and passed on once, when it is up')
    now = LIVE_INTERVAL_MS
    clock.tick()
    assert.deepEqual(
      heard.map((messages) => messages.map((message) => message.content)).at(-1),
      ['newest'],
      'the latest held one replaces the rest',
    )
    host.receive(
      JSON.stringify({
        t: 'transcript',
        messages: [{ ...said('big'), content: 'x'.repeat(3_000_000) }],
      }),
    )
    host.close()
    const big = heard.at(-1)?.at(0)?.content ?? ''
    assert.ok(big.length < 200_000, 'a field is cut to what the live view carries')
    assert.match(big, /^… \(\d+ earlier characters not carried\)/)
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
