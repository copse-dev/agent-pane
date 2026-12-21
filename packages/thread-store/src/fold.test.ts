import { createHash } from 'node:crypto'
import { deepStrictEqual, ok, strictEqual, throws } from 'node:assert/strict'
import { test } from 'node:test'
import type { Message, Thread, ThreadReviewReport } from './thread-types.ts'
import {
  TOOL_RESULT_UNAVAILABLE,
  attachHookCards,
  explodeThread,
  foldThread,
  isToolArgsBlobRef,
  refsOfLine,
  slimToolContent,
  type FileToWrite,
  type RefResolver,
} from './fold.ts'
import { idPathSegment } from './blob-names.ts'
import {
  SPINE_SCHEMA_VERSION,
  parseSpine,
  serializeSpineLine,
  parseSpineEntries,
  type SpineHookRunLine,
  type SpineMessageLine,
  type ThreadMeta,
} from './spine-schema.ts'
import { isRecord } from '@copse/std/unknown-value.ts'

const hash = (s: string): string => createHash('sha256').update(s, 'utf8').digest('hex')

/** Resolver over an in-memory {ref -> contents} map, as the store's fs would provide. */
function resolverFor(files: FileToWrite[]): RefResolver {
  const map = new Map(files.map((f) => [f.ref, f.contents]))
  return (ref) => {
    const contents = map.get(ref)
    if (contents === undefined) throw new Error(`missing ref: ${ref}`)
    return contents
  }
}

function meta(overrides: Partial<ThreadMeta> = {}): ThreadMeta {
  return {
    id: 't1',
    title: 'A thread',
    status: 'idle',
    usage: { inputTokens: 10, outputTokens: 20 },
    createdAt: 1,
    updatedAt: 2,
    ...overrides,
  }
}

function roundTrip(messages: Message[], threadMeta: ThreadMeta = meta()): Thread {
  const { spine, files } = explodeThread(messages, hash)
  return foldThread(threadMeta, spine, resolverFor(files), { hash })
}

test('round-trips a simple user + assistant exchange', () => {
  const messages: Message[] = [
    { id: 'u1', role: 'user', content: 'hi', toolCalls: [], createdAt: 100 },
    { id: 'a1', role: 'assistant', content: 'hello', toolCalls: [], createdAt: 200 },
  ]
  deepStrictEqual(roundTrip(messages).messages, messages)
})

test('round-trips a message whose body contains a --- fence', () => {
  const messages: Message[] = [
    {
      id: 'a1',
      role: 'assistant',
      content: '---\nfoo: bar\n---\nbody',
      toolCalls: [],
      createdAt: 1,
    },
  ]
  deepStrictEqual(roundTrip(messages).messages, messages)
})

test('round-trips reasoning, images, canvas artefacts, commandSummary, toolSummary, and runSummary', () => {
  const messages: Message[] = [
    {
      id: 'a1',
      role: 'assistant',
      content: 'done',
      reasoning: 'let me think\n---\nabout it',
      images: ['data:image/png;base64,iVBORw0KGgo=', 'data:image/gif;base64,R0lGOD=='],
      canvasArtefacts: [{ title: 'Tool rollup approaches' }],
      commandSummary: 'ran two commands',
      toolSummary: 'Read the settings UI',
      // Only ever set on a run's anchor, and distinct from that message's own
      // toolSummary — the run's label covers the messages that follow it too.
      runSummary: 'Checked CI, branch state, and test coverage',
      toolCalls: [],
      createdAt: 5,
    },
  ]
  deepStrictEqual(roundTrip(messages).messages, messages)
})

test('round-trips a user message with transcript attachments', () => {
  const messages: Message[] = [
    {
      id: 'u1',
      role: 'user',
      // The ￼ placeholder marks where the pasted block sits inline.
      content: 'apply this ￼ to the intro',
      promptRepresentation: 'canonical-provider',
      attachments: [
        { kind: 'paste', label: 'Editor feedback', content: 'Use the shorter heading.' },
        { kind: 'file', label: 'notes.txt', content: 'release checklist\n- test\n' },
        { kind: 'thread', label: 'Auth refactor' },
      ],
      toolCalls: [],
      createdAt: 7,
    },
  ]
  deepStrictEqual(roundTrip(messages).messages, messages)
})

test('round-trips a message-anchored post-turn review', () => {
  const messages: Message[] = [
    {
      id: 'a1',
      role: 'assistant',
      content: 'done',
      toolCalls: [],
      review: { status: 'done', summary: '1 likely bug: off-by-one in the loop.' },
      createdAt: 7,
    },
  ]
  deepStrictEqual(roundTrip(messages).messages, messages)
})

test('round-trips separate Copse Reviewer reports on their assistant messages', () => {
  const report: ThreadReviewReport = {
    status: 'done',
    startedAt: 10,
    models: { reviewer: 'gpt-5', challenger: null },
    lenses: ['correctness'],
    baseRef: 'main',
    headCommit: 'abc',
    dirtyWorkingTree: false,
    execution: { backend: '', strength: 'none', executed: false, reason: 'unavailable' },
    checks: [],
    notChecked: ['Tests'],
    findings: [],
    appendix: 0,
    refuted: 0,
    reviewers: [],
    verification: null,
    durationMs: 12,
  }
  const messages: Message[] = [
    {
      id: 'a1',
      role: 'assistant',
      content: 'First',
      toolCalls: [],
      createdAt: 1,
      reviewReport: report,
    },
    {
      id: 'a2',
      role: 'assistant',
      content: 'Second',
      toolCalls: [],
      createdAt: 2,
      reviewReport: { ...report, startedAt: 20, note: 'Second review' },
    },
  ]
  deepStrictEqual(roundTrip(messages).messages, messages)
})

test('round-trips structured terminal diagnostics', () => {
  const messages: Message[] = [
    {
      id: 'a1',
      role: 'assistant',
      content: 'An error occurred.',
      toolCalls: [],
      turnOutcome: {
        status: 'failed',
        stopReason: 'error',
        rawStopReason: 'INTERNAL_ERROR',
        source: 'provider',
        executor: 'acp',
        provider: 'claude-agent-acp',
        model: 'acp:claude-agent-acp#opus[1m]',
        lastEvent: 'tool',
        error: {
          name: 'RequestError',
          code: -32603,
          message: 'Internal error',
          details: 'Internal error during token generation',
        },
        endedAt: 9,
      },
      createdAt: 7,
    },
  ]
  deepStrictEqual(roundTrip(messages).messages, messages)
})

test('round-trips tool calls with inline args and a spilled result', () => {
  const messages: Message[] = [
    {
      id: 'a1',
      role: 'assistant',
      content: '',
      toolCalls: [
        {
          id: 'tc1',
          name: 'read_file',
          args: { path: 'x.ts', start_line: 1 },
          status: 'done',
          result: 'file contents\nwith lines',
          editStats: { additions: 3, deletions: 1 },
        },
      ],
      createdAt: 5,
    },
  ]
  deepStrictEqual(roundTrip(messages).messages, messages)
})

test('spills oversized tool args to a blob and folds them back', () => {
  const fat = 'x'.repeat(3000)
  const messages: Message[] = [
    {
      id: 'a1',
      role: 'assistant',
      content: '',
      toolCalls: [
        {
          id: 'tc-fat',
          name: 'run_shell',
          args: { command: `echo ${fat}` },
          status: 'done',
          result: 'ok',
        },
      ],
      createdAt: 5,
    },
  ]
  const { spine, files } = explodeThread(messages, hash)
  const argsBlob = files.find((f) => f.ref.endsWith('.args.json'))
  ok(argsBlob)
  const parsedArgs: unknown = JSON.parse(argsBlob.contents)
  ok(isRecord(parsedArgs))
  strictEqual(typeof parsedArgs['command'], 'string')
  ok(String(parsedArgs['command']).includes(fat))
  const tc = spine[0]?.toolCalls[0]
  ok(tc)
  const tcArgs: unknown = tc.args
  ok(isRecord(tcArgs))
  strictEqual(tcArgs['ref'], `blobs/a1.tool-0/${hash(argsBlob.contents)}.args.json`)
  deepStrictEqual(foldThread(meta(), spine, resolverFor(files), { hash }).messages, messages)
})

test('round-trips ACP tool-call display metadata (kind + resultFormat)', () => {
  // External ACP agents tag calls with a kind ('read', 'execute', …) and
  // Markdown-formatted results; both must survive persistence or reloaded
  // threads lose their grouping, shell labels, and Markdown rendering.
  const messages: Message[] = [
    {
      id: 'a1',
      role: 'assistant',
      content: '',
      toolCalls: [
        {
          id: 'tc1',
          name: 'Read src/x.ts (1 - 40)',
          args: { file_path: 'src/x.ts' },
          status: 'done',
          result: '1\tcontents',
          kind: 'read',
          resultFormat: 'markdown',
        },
        {
          id: 'tc2',
          name: 'git status',
          args: { command: 'git status' },
          status: 'done',
          result: '```console\nclean\n```',
          kind: 'execute',
          resultFormat: 'markdown',
        },
      ],
      createdAt: 5,
    },
  ]
  deepStrictEqual(roundTrip(messages).messages, messages)
})

test('round-trips the lengths of system-reminder blocks appended to a result', () => {
  // The transcript shows exactly these blocks as Copse notes; after a reload a
  // lost field would print their tags again, and a malformed one must not
  // reclassify tool output.
  const block = '<system-reminder>\nnote\n</system-reminder>'
  const messages: Message[] = [
    {
      id: 'a1',
      role: 'assistant',
      content: '',
      toolCalls: [
        {
          id: 'tc1',
          name: 'find_files',
          args: {},
          status: 'done',
          result: `found\n\n${block}`,
          appendedReminderLengths: [block.length],
        },
      ],
      createdAt: 5,
    },
  ]
  deepStrictEqual(roundTrip(messages).messages, messages)

  const { spine, files } = explodeThread(messages, hash)
  const call = spine[0]?.toolCalls[0]
  ok(call)
  for (const malformed of [[], [-1], [1.5], ['12'], 'x']) {
    // Through the real on-disk decode path, as a hand-edited events.jsonl would be.
    const tampered = parseSpine(
      JSON.stringify({ ...spine[0], toolCalls: [{ ...call, appendedReminderLengths: malformed }] }),
    )
    const folded = foldThread(meta(), tampered, resolverFor(files), { hash })
    strictEqual(folded.messages[0]?.toolCalls[0]?.appendedReminderLengths, undefined)
  }
})

test('round-trips a command phase and drops a malformed one', () => {
  // The card's last observed stage must survive a reload (#3956); a hand-edited
  // or drifted value must not reach the renderer as a bogus stage.
  const messages: Message[] = [
    {
      id: 'a1',
      role: 'assistant',
      content: '',
      toolCalls: [
        {
          id: 'tc1',
          name: 'run_shell',
          args: { command: 'npm test' },
          status: 'error',
          result: 'Command timed out after 1000ms.',
          commandPhase: { state: 'timed_out', since: 7, launched: true },
        },
        {
          id: 'tc2',
          name: 'run_shell',
          args: { command: 'npm ci' },
          status: 'done',
          result: 'Refused.',
          commandPhase: { state: 'not_started', since: 8, launched: false, reason: 'Refused.' },
        },
      ],
      createdAt: 5,
    },
  ]
  deepStrictEqual(roundTrip(messages).messages, messages)

  const { spine, files } = explodeThread(messages, hash)
  const call = spine[0]?.toolCalls[0]
  ok(call)
  for (const malformed of [
    { state: 'sleeping', since: 1, launched: true },
    { state: 'exited', since: '1', launched: true },
    { state: 'exited', since: 1 },
    'running',
  ]) {
    const tampered = parseSpine(
      JSON.stringify({ ...spine[0], toolCalls: [{ ...call, commandPhase: malformed }] }),
    )
    const folded = foldThread(meta(), tampered, resolverFor(files), { hash })
    strictEqual(folded.messages[0]?.toolCalls[0]?.commandPhase, undefined)
  }
})

test('round-trips a deferred tool call and drops a malformed marker', () => {
  // A reload must not turn a held-back edit back into a completed "Edited" card.
  const messages: Message[] = [
    {
      id: 'a1',
      role: 'assistant',
      content: '',
      toolCalls: [
        {
          id: 'tc1',
          name: 'write_file',
          args: { path: 'packages/api/first.ts', content: 'x' },
          status: 'done',
          result: 'Edit deferred because…',
          deferred: true,
        },
      ],
      createdAt: 5,
    },
  ]
  deepStrictEqual(roundTrip(messages).messages, messages)

  const { spine, files } = explodeThread(messages, hash)
  const call = spine[0]?.toolCalls[0]
  ok(call)
  strictEqual(call.deferred, true)
  for (const malformed of [false, 'true', 1, {}]) {
    const tampered = parseSpine(
      JSON.stringify({ ...spine[0], toolCalls: [{ ...call, deferred: malformed }] }),
    )
    const folded = foldThread(meta(), tampered, resolverFor(files), { hash })
    strictEqual(folded.messages[0]?.toolCalls[0]?.deferred, undefined)
  }
})

test('round-trips tool-result images through referenced blobs', () => {
  const dataUrl = 'data:image/png;base64,aW1hZ2UtYnl0ZXM='
  const messages: Message[] = [
    {
      id: 'a1',
      role: 'assistant',
      content: '',
      toolCalls: [
        {
          id: 'tc-image',
          name: 'Generate image',
          args: {},
          status: 'done',
          result: 'Created the image.',
          resultFormat: 'markdown',
          images: [{ dataUrl, name: 'concept.png', kind: 'screenshot' }],
        },
      ],
      createdAt: 5,
    },
  ]
  const { spine, files } = explodeThread(messages, hash)
  const imageRef = spine[0]?.toolCalls[0]?.images?.[0]?.dataUrl
  ok(imageRef)
  strictEqual(imageRef.ref, `blobs/a1.tool-0/${hash(dataUrl)}.img-0.dataurl`)
  strictEqual(files.find((file) => file.ref === imageRef.ref)?.contents, dataUrl)
  strictEqual(
    JSON.stringify(spine).includes(dataUrl),
    false,
    'the spine must not inline base64 data',
  )
  deepStrictEqual(foldThread(meta(), spine, resolverFor(files), { hash }).messages, messages)
})

test('leaves the tool images it is told to on disk, with their ACP repeats', () => {
  const large = `data:image/png;base64,${'QkFER0U'.repeat(20)}`
  const small = 'data:image/png;base64,aWNvbg=='
  const call = (id: string, dataUrl: string): Message['toolCalls'][number] => ({
    id,
    name: 'image_gen',
    args: {},
    status: 'done',
    result: 'Generated.',
    images: [{ dataUrl, kind: 'screenshot' }],
    content: [
      { type: 'content', content: { type: 'text', text: 'Revised prompt' } },
      { type: 'content', content: { type: 'image', dataUrl, mimeType: 'image/png' } },
    ],
  })
  const messages: Message[] = [
    {
      id: 'a1',
      role: 'assistant',
      content: '',
      toolCalls: [call('tc-large', large), call('tc-small', small)],
      createdAt: 5,
    },
  ]
  const { spine, files } = explodeThread(messages, hash)
  const largeRef = `blobs/a1.tool-0/${hash(large)}.img-0.dataurl`
  // The store sizes this blob instead of reading it: the resolver never has it.
  const resolve = resolverFor(files.filter((file) => file.ref !== largeRef))
  const references: string[] = []
  const folded = foldThread(meta(), spine, resolve, {
    hash,
    storedImages: {
      sizes: new Map([[largeRef, large.length]]),
      reference: (ref) => {
        references.push(ref.ref)
        return `copse-stored-image:${ref.ref}#${ref.sha256}`
      },
    },
  })
  const expected = `copse-stored-image:${largeRef}#${hash(large)}`
  const [largeCall, smallCall] = folded.messages[0]?.toolCalls ?? []
  ok(largeCall)
  strictEqual(largeCall.images?.[0]?.dataUrl, expected)
  deepStrictEqual(largeCall.content?.[1], {
    type: 'content',
    content: { type: 'image', dataUrl: expected, mimeType: 'image/png' },
  })
  deepStrictEqual(largeCall.content[0], {
    type: 'content',
    content: { type: 'text', text: 'Revised prompt' },
  })
  // An image the store read is inlined, and its repeat with it.
  deepStrictEqual(smallCall, messages[0]?.toolCalls[1])
  deepStrictEqual(references, [largeRef])
})

test('slims a content blob that repeats an image left on disk, and refuses a changed one', () => {
  const image = `data:image/png;base64,${'U0xJTQ'.repeat(16)}`
  const other = `data:image/png;base64,${'T1RIRVI'.repeat(16)}`
  const serialized = JSON.stringify([
    { type: 'content', content: { type: 'text', text: 'Revised prompt' } },
    { type: 'content', content: { type: 'image', dataUrl: image, mimeType: 'image/png' } },
    { type: 'content', content: { type: 'image', dataUrl: other, mimeType: 'image/png' } },
  ])
  const contentRef = { ref: 'blobs/a1.tool-0.acp-content.json', sha256: hash(serialized) }
  const leftOnDisk = [
    {
      ref: { ref: 'blobs/a1.tool-0-img-0.dataurl', sha256: hash(image) },
      size: image.length,
      reference: 'copse-stored-image:a1',
    },
  ]
  deepStrictEqual(slimToolContent(serialized, contentRef, leftOnDisk, hash), [
    { type: 'content', content: { type: 'text', text: 'Revised prompt' } },
    {
      type: 'content',
      content: { type: 'image', dataUrl: 'copse-stored-image:a1', mimeType: 'image/png' },
    },
    // Not a repeat of anything left on disk: kept as it is.
    { type: 'content', content: { type: 'image', dataUrl: other, mimeType: 'image/png' } },
  ])
  strictEqual(
    slimToolContent(serialized, { ...contentRef, sha256: hash('changed') }, leftOnDisk, hash),
    null,
  )
})

test('a subagent image is read even when its ref is listed to stay on disk', () => {
  const nestedUrl = 'data:image/png;base64,bmVzdGVkLWltYWdl'
  const messages: Message[] = [
    {
      id: 'a1',
      role: 'assistant',
      content: '',
      toolCalls: [
        {
          id: 'tc-sub',
          name: 'explore',
          args: {},
          status: 'done',
          result: 'summary',
          subagent: {
            id: 'sub1',
            kind: 'explore',
            status: 'done',
            prompt: 'p',
            summary: 'found',
            messages: [
              {
                id: 'sm1',
                role: 'assistant',
                content: '',
                toolCalls: [
                  {
                    id: 'call_0',
                    name: 'screenshot',
                    args: {},
                    status: 'done',
                    result: 'ok',
                    images: [{ dataUrl: nestedUrl }],
                  },
                ],
              },
            ],
          },
        },
      ],
      createdAt: 5,
    },
  ]
  const { spine, files } = explodeThread(messages, hash)
  // A subagent's refs are relative to its own directory, so the sizes a store
  // gathers for the thread's top-level blobs never apply to them.
  const folded = foldThread(meta(), spine, resolverFor(files), {
    hash,
    storedImages: {
      sizes: new Map([[`blobs/sm1.tool-0/${hash(nestedUrl)}.img-0.dataurl`, nestedUrl.length]]),
      reference: () => 'copse-stored-image:unexpected',
    },
  })
  strictEqual(
    folded.messages[0]?.toolCalls[0]?.subagent?.messages[0]?.toolCalls[0]?.images?.[0]?.dataUrl,
    nestedUrl,
  )
})

test("keeps whether a container card's user roles were decided by the app", () => {
  const card = (userAttributed: boolean): Message[] => [
    {
      id: `a-${String(userAttributed)}`,
      role: 'assistant',
      content: '',
      toolCalls: [
        {
          id: 'tc-run',
          name: 'container_run',
          args: {},
          status: 'done',
          result: 'Finished',
          subagent: {
            id: 'run-1',
            kind: 'container',
            status: 'done',
            prompt: 'p',
            summary: null,
            messages: [{ id: 'u1', role: 'user', content: 'Now add a test', toolCalls: [] }],
            ...(userAttributed ? { userAttributed: true as const } : {}),
          },
        },
      ],
      createdAt: 5,
    },
  ]
  for (const attributed of [true, false]) {
    const { spine, files } = explodeThread(card(attributed), hash)
    const folded = foldThread(meta(), spine, resolverFor(files), { hash })
    strictEqual(folded.messages[0]?.toolCalls[0]?.subagent?.userAttributed, attributed || undefined)
  }
})

test('round-trips visual evidence through content-addressed blobs', () => {
  const dataUrl = 'data:image/png;base64,ZXZpZGVuY2UtcGl4ZWxz'
  const messages: Message[] = [
    {
      id: 'a-evidence',
      role: 'assistant',
      content: 'The focus treatment now remains visible.',
      toolCalls: [],
      visualEvidence: [
        {
          id: 'evidence-1',
          kind: 'screenshot',
          caption: 'The repaired control retains its focus ring.',
          createdAt: 2,
          toolCallId: 'present-1',
          assets: [
            {
              id: 'asset-1',
              label: 'Screenshot',
              mimeType: 'image/png',
              width: 1280,
              height: 800,
              capturedAt: 1,
              source: {
                kind: 'browser',
                viewId: 'tab-1',
                title: 'Preview',
                url: 'http://localhost:3000/',
              },
              dataUrl,
            },
          ],
        },
      ],
      createdAt: 3,
    },
  ]

  const { spine, files } = explodeThread(messages, hash)
  const imageRef = spine[0]?.visualEvidence?.[0]?.assets[0]?.dataUrl
  ok(imageRef)
  strictEqual(imageRef.ref, `blobs/evidence/${hash(dataUrl)}.dataurl`)
  strictEqual(files.find((file) => file.ref === imageRef.ref)?.contents, dataUrl)
  strictEqual(JSON.stringify(spine).includes(dataUrl), false)
  deepStrictEqual(foldThread(meta(), spine, resolverFor(files), { hash }).messages, messages)
})

test('keeps a thread readable when a visual evidence blob is unavailable', () => {
  const message: Message = {
    id: 'a-evidence',
    role: 'assistant',
    content: 'The comparison was captured.',
    toolCalls: [],
    visualEvidence: [
      {
        id: 'evidence-1',
        kind: 'screenshot',
        caption: 'Saved proof.',
        createdAt: 2,
        toolCallId: 'present-1',
        assets: [
          {
            id: 'asset-1',
            label: 'Screenshot',
            mimeType: 'image/png',
            width: 1280,
            height: 800,
            capturedAt: 1,
            source: {
              kind: 'browser',
              viewId: 'tab-1',
              title: 'Preview',
              url: 'http://localhost:3000/',
            },
            dataUrl: 'data:image/png;base64,bWlzc2luZw==',
          },
        ],
      },
    ],
    createdAt: 3,
  }
  const { spine, files } = explodeThread([message], hash)
  const withoutEvidence = files.filter((file) => !file.ref.startsWith('blobs/evidence/'))
  const folded = foldThread(meta(), spine, resolverFor(withoutEvidence), { hash })
  const asset = folded.messages[0]?.visualEvidence?.[0]?.assets[0]
  ok(asset)
  strictEqual(asset.dataUrl, undefined)
  strictEqual(asset.unavailableReason, 'Evidence image is unavailable.')
})

test('round-trips ACP rich content through blob refs without leaking base64 into spine or Markdown', () => {
  const image = 'data:image/png;base64,YWNwLWltYWdl'
  const audio = 'data:audio/ogg;base64,YWNwLWF1ZGlv'
  const binary = 'data:application/octet-stream;base64,YWNwLWJpbmFyeQ=='
  const messages: Message[] = [
    {
      id: 'a-rich',
      role: 'assistant',
      content: 'Here are the outputs.',
      contentBlocks: [
        { type: 'image', dataUrl: image, mimeType: 'image/png', uri: 'concept.png' },
        {
          type: 'resource_link',
          uri: 'https://example.test/report',
          name: 'report',
          title: 'Report',
        },
      ],
      reasoning: 'Checked the artefacts.',
      reasoningBlocks: [{ type: 'audio', dataUrl: audio, mimeType: 'audio/ogg' }],
      toolCalls: [
        {
          id: 'tc-rich',
          name: 'inspect_outputs',
          title: 'Inspect outputs',
          programmaticName: 'inspect_outputs',
          args: {},
          status: 'done',
          result: null,
          kind: 'search',
          locations: [{ path: 'src/a.ts', line: 12 }],
          content: [
            {
              type: 'content',
              content: {
                type: 'resource',
                uri: 'file:///archive.bin',
                mimeType: 'application/octet-stream',
                dataUrl: binary,
              },
            },
            { type: 'diff', path: 'src/a.ts', oldText: 'old', newText: 'new' },
            { type: 'terminal', terminalId: 'terminal-1' },
          ],
        },
      ],
      createdAt: 5,
    },
  ]

  const { spine, files } = explodeThread(messages, hash)
  const line = spine[0]
  ok(line)
  const serializedSpine = JSON.stringify(spine)
  strictEqual(serializedSpine.includes('base64,'), false)
  strictEqual(line.contentBlocks?.ref, 'blobs/a-rich.acp-content.json')
  strictEqual(line.reasoningBlocks?.ref, 'blobs/a-rich.acp-reasoning.json')
  const toolContent = line.toolCalls[0]?.content
  ok(toolContent)
  strictEqual(toolContent.ref, `blobs/a-rich.tool-0/${toolContent.sha256}.acp-content.json`)
  for (const file of files.filter((entry) => entry.ref.endsWith('.md'))) {
    strictEqual(file.contents.includes('base64,'), false)
  }
  deepStrictEqual(foldThread(meta(), spine, resolverFor(files), { hash }).messages, messages)
})

test('distinguishes a null result from an empty-string result', () => {
  const messages: Message[] = [
    {
      id: 'a1',
      role: 'assistant',
      content: '',
      toolCalls: [
        { id: 'tc1', name: 'a', args: {}, status: 'done', result: null },
        { id: 'tc2', name: 'b', args: {}, status: 'done', result: '' },
      ],
      createdAt: 5,
    },
  ]
  const [msg] = roundTrip(messages).messages
  if (!msg) throw new Error('expected one message')
  strictEqual(msg.toolCalls[0]?.result, null)
  strictEqual(msg.toolCalls[1]?.result, '')
})

test('round-trips a nested subagent session', () => {
  const messages: Message[] = [
    {
      id: 'a1',
      role: 'assistant',
      content: 'exploring',
      toolCalls: [
        {
          id: 'tc1',
          name: 'explore',
          args: { prompt: 'find the bug' },
          status: 'done',
          result: 'summary text',
          subagent: {
            id: 'sub1',
            kind: 'explore',
            status: 'done',
            prompt: 'find the bug',
            summary: 'found it',
            model: 'claude-sonnet-4-6',
            usage: { inputTokens: 5, outputTokens: 6 },
            messages: [
              { id: 'sm1', role: 'user', content: 'go', toolCalls: [], createdAt: 1 },
              {
                id: 'sm2',
                role: 'assistant',
                content: 'searching',
                toolCalls: [
                  {
                    id: 'stc1',
                    name: 'search_code',
                    args: { pattern: 'x' },
                    status: 'done',
                    result: 'match',
                  },
                ],
              },
            ],
          },
        },
      ],
      createdAt: 5,
    },
  ]
  deepStrictEqual(roundTrip(messages).messages, messages)
})

test('round-trips a per-message primary-chat model', () => {
  const messages: Message[] = [
    {
      id: 'a1',
      role: 'assistant',
      content: 'from sonnet',
      model: 'claude-sonnet-4-6',
      toolCalls: [],
      createdAt: 1,
    },
  ]
  deepStrictEqual(roundTrip(messages).messages, messages)
})

test('preserves thread metadata around the messages', () => {
  const m = meta({
    title: 'Kept',
    todos: [{ id: 'x', content: 'do', status: 'pending' }],
    model: 'gpt-5',
  })
  const folded = roundTrip(
    [{ id: 'u1', role: 'user', content: 'hi', toolCalls: [], createdAt: 1 }],
    m,
  )
  strictEqual(folded.title, 'Kept')
  strictEqual(folded.model, 'gpt-5')
  deepStrictEqual(folded.todos, [{ id: 'x', content: 'do', status: 'pending' }])
})

test('throws on a tampered message body (hash mismatch)', () => {
  const messages: Message[] = [
    { id: 'a1', role: 'assistant', content: 'original', toolCalls: [], createdAt: 1 },
  ]
  const { spine, files } = explodeThread(messages, hash)
  const tampered = files.map((f) =>
    f.ref === 'messages/a1.md' ? { ...f, contents: f.contents.replace('original', 'tampered') } : f,
  )
  throws(() => foldThread(meta(), spine, resolverFor(tampered), { hash }), /hash mismatch/)
})

test('skips hash verification when no hash fn is provided', () => {
  const messages: Message[] = [
    { id: 'a1', role: 'assistant', content: 'x', toolCalls: [], createdAt: 1 },
  ]
  const { spine, files } = explodeThread(messages, hash)
  const folded = foldThread(meta(), spine, resolverFor(files))
  deepStrictEqual(folded.messages, messages)
})

/** An assistant message with one tool call that spills every kind of tool blob. */
function toolHeavyMessage(id: string, toolCallId: string, result: string): Message {
  return {
    id,
    role: 'assistant',
    content: '',
    toolCalls: [
      {
        id: toolCallId,
        name: 'read_file',
        args: { path: 'x'.repeat(3000) },
        status: 'done',
        result,
        content: [{ type: 'content', content: { type: 'text', text: result } }],
        images: [{ dataUrl: `data:image/png;base64,${result}` }],
      },
    ],
    createdAt: 1,
  }
}

test('names immutable tool blobs by message, position and payload hash', () => {
  // Providers that number calls per response (`call_0`, Kimi's
  // `functions.read:0`) repeat ids across turns.
  const messages = [
    toolHeavyMessage('a1', 'call_0', 'first'),
    toolHeavyMessage('a2', 'call_0', 'second'),
  ]
  const { files } = explodeThread(messages, hash)
  const refs = files.map((f) => f.ref)
  strictEqual(new Set(refs).size, refs.length, 'every file must have its own path')
  deepStrictEqual(roundTrip(messages).messages, messages)
})

test('keeps provider-controlled tool-call ids out of blob paths', () => {
  const ids = ['../../../escape', 'a/b', 'functions.read:0', 'C:\\x', '']
  const messages = ids.map((id, i) => toolHeavyMessage(`a${String(i)}`, id, `r${String(i)}`))
  const { spine, files } = explodeThread(messages, hash)
  for (const file of files) {
    ok(
      /^(messages|blobs)\/a\d[\w.-]*(?:\/[a-f0-9]{64}\.[\w.-]+)?$/.test(file.ref),
      `unexpected path ${file.ref}`,
    )
  }
  strictEqual(spine[0]?.toolCalls[0]?.id, '../../../escape')
  deepStrictEqual(roundTrip(messages).messages, messages)
})

/** Rewrite exploded tool blobs to the pre-message-scoped `blobs/<toolCallId>…` names. */
function withLegacyToolBlobNames(
  spine: SpineMessageLine[],
  files: FileToWrite[],
  naming: 'tool-id' | 'message-index' = 'tool-id',
): { spine: SpineMessageLine[]; files: FileToWrite[] } {
  const renames = new Map<string, string>()
  const legacySpine = spine.map((line) => {
    const raw = JSON.stringify(line)
    let renamed = raw
    line.toolCalls.forEach((tc, index) => {
      const base = `blobs/${line.id}.tool-${String(index)}/`
      for (const file of files) {
        if (file.ref.startsWith(base)) {
          const suffix = file.ref.slice(base.length).replace(/^[^.]+\./, '')
          const prefix = naming === 'tool-id' ? tc.id : `${line.id}.tool-${String(index)}`
          const historicalRef = `blobs/${prefix}${suffix.startsWith('img-') ? '-' : '.'}${suffix}`
          renames.set(file.ref, historicalRef)
          renamed = renamed.replaceAll(JSON.stringify(file.ref), JSON.stringify(historicalRef))
        }
      }
    })
    return parseSpine(renamed)[0] ?? line
  })
  return {
    spine: legacySpine,
    files: files.map((f) => ({ ...f, ref: renames.get(f.ref) ?? f.ref })),
  }
}

test('still folds threads written with legacy tool-call-id blob names', () => {
  const messages = [toolHeavyMessage('a1', 'tc-old', 'legacy')]
  const exploded = explodeThread(messages, hash)
  const legacy = withLegacyToolBlobNames(exploded.spine, exploded.files)
  const legacyLine = legacy.spine[0]
  ok(legacyLine)
  const tc = legacyLine.toolCalls[0]
  ok(tc)
  strictEqual(tc.result?.ref, 'blobs/tc-old.result.txt')
  ok(isRecord(tc.args))
  strictEqual(tc.args['ref'], 'blobs/tc-old.args.json')
  deepStrictEqual(
    foldThread(meta(), legacy.spine, resolverFor(legacy.files), { hash }).messages,
    messages,
  )
  deepStrictEqual(refsOfLine(legacyLine).files.sort(), [
    'blobs/tc-old-img-0.dataurl',
    'blobs/tc-old.acp-content.json',
    'blobs/tc-old.args.json',
    'blobs/tc-old.result.txt',
    'messages/a1.md',
  ])
})

test('still folds terminal tool payloads written with the old message-index names', () => {
  const messages = [toolHeavyMessage('a1', 'tc-old', 'legacy index')]
  const exploded = explodeThread(messages, hash)
  const legacy = withLegacyToolBlobNames(exploded.spine, exploded.files, 'message-index')
  deepStrictEqual(
    foldThread(meta(), legacy.spine, resolverFor(legacy.files), { hash }).messages,
    messages,
  )
  ok(legacy.files.some((file) => file.ref === 'blobs/a1.tool-0.args.json'))
  ok(legacy.files.some((file) => file.ref === 'blobs/a1.tool-0.result.txt'))
})

test('a late patch leaves every earlier tool payload readable before the spine changes', () => {
  const original = toolHeavyMessage('a1', 'call_0', 'original')
  const patched = toolHeavyMessage('a1', 'call_0', 'updated')
  const patchedTool = patched.toolCalls[0]
  ok(patchedTool)
  patchedTool.args = { path: 'y'.repeat(3000) }
  const before = explodeThread([original], hash)
  const after = explodeThread([patched], hash)
  const written = new Map([...before.files, ...after.files].map((file) => [file.ref, file]))
  const resolve = resolverFor([...written.values()])
  deepStrictEqual(foldThread(meta(), before.spine, resolve, { hash }).messages, [original])
  deepStrictEqual(foldThread(meta(), after.spine, resolve, { hash }).messages, [patched])
})

test('isToolArgsBlobRef accepts exact immutable, indexed and legacy spill names only', () => {
  const slot = { messageId: 'a1', index: 2, toolCallId: 'tc' }
  const ref = (path: string, sha256 = 'x'): unknown => ({ ref: path, sha256 })
  const digest = hash('args')
  ok(isToolArgsBlobRef(slot, ref(`blobs/a1.tool-2/${digest}.args.json`, digest)))
  strictEqual(
    isToolArgsBlobRef(slot, ref(`blobs/a1.tool-2/${hash('different')}.args.json`, digest)),
    false,
  )
  ok(isToolArgsBlobRef(slot, ref('blobs/a1.tool-2.args.json')))
  ok(isToolArgsBlobRef(slot, ref('blobs/tc.args.json')))
  ok(
    isToolArgsBlobRef(
      { ...slot, toolCallId: 'call\n1' },
      ref(`blobs/${idPathSegment('call\n1')}.args.json`),
    ),
  )
  // A tool's own args that merely look like a ref stay inline args.
  strictEqual(isToolArgsBlobRef(slot, ref('blobs/a1.tool-1.args.json')), false)
  strictEqual(isToolArgsBlobRef(slot, ref('blobs/other.args.json')), false)
  strictEqual(isToolArgsBlobRef(slot, { ref: 'blobs/a1.tool-2.args.json' }), false)
})

test('a tool blob that fails its hash degrades that tool call, not the thread', () => {
  const block = '<system-reminder>note</system-reminder>'
  const damaged = toolHeavyMessage('a1', 'call_0', `first\n\n${block}`)
  const damagedTool = damaged.toolCalls[0]
  ok(damagedTool)
  damagedTool.appendedReminderLengths = [block.length]
  const intact = toolHeavyMessage('a2', 'call_0', 'second')
  const { spine, files } = explodeThread([damaged, intact], hash)
  // The shape the reused-id bug left behind: another call's bytes under a1's refs.
  const tampered = files.map((f) =>
    f.ref.startsWith('blobs/a1.tool-0') ? { ...f, contents: `${f.contents}!` } : f,
  )
  const reported: string[] = []
  const folded = foldThread(meta(), spine, resolverFor(tampered), {
    hash,
    onIntegrityFailure: (ref) => reported.push(ref),
  })

  const [first, second] = folded.messages
  deepStrictEqual(first?.toolCalls[0], {
    id: 'call_0',
    name: 'read_file',
    args: {},
    status: 'done',
    result: TOOL_RESULT_UNAVAILABLE,
  })
  deepStrictEqual(second, intact)
  deepStrictEqual(
    reported.sort(),
    files
      .filter((file) => file.ref.startsWith('blobs/a1.tool-0/'))
      .map((file) => file.ref)
      .sort(),
  )
})

test('a missing tool blob still fails the fold', () => {
  const { spine, files } = explodeThread([toolHeavyMessage('a1', 'tc', 'r')], hash)
  const without = files.filter((f) => !f.ref.endsWith('.result.txt'))
  throws(() => foldThread(meta(), spine, resolverFor(without), { hash }), /missing ref/)
})

test('reports a damaged subagent tool blob by its thread-relative path', () => {
  const messages: Message[] = [
    {
      id: 'a1',
      role: 'assistant',
      content: '',
      toolCalls: [
        {
          id: 'tc-sub',
          name: 'explore',
          args: {},
          status: 'done',
          result: 'summary',
          subagent: {
            id: 'sub1',
            kind: 'explore',
            status: 'done',
            prompt: 'p',
            summary: 'found',
            messages: [
              {
                id: 'sm1',
                role: 'assistant',
                content: 'nested',
                toolCalls: [
                  { id: 'call_0', name: 'grep', args: {}, status: 'done', result: 'hit' },
                ],
              },
            ],
          },
        },
      ],
      createdAt: 1,
    },
  ]
  const { spine, files } = explodeThread(messages, hash)
  const nestedRef = `subagents/sub1/blobs/sm1.tool-0/${hash('hit')}.result.txt`
  ok(files.some((f) => f.ref === nestedRef))
  const tampered = files.map((f) => (f.ref === nestedRef ? { ...f, contents: 'other' } : f))
  const reported: string[] = []
  const folded = foldThread(meta(), spine, resolverFor(tampered), {
    hash,
    onIntegrityFailure: (ref) => reported.push(ref),
  })
  deepStrictEqual(reported, [nestedRef])
  strictEqual(
    folded.messages[0]?.toolCalls[0]?.subagent?.messages[0]?.toolCalls[0]?.result,
    TOOL_RESULT_UNAVAILABLE,
  )
})

test('error-role messages round-trip', () => {
  const messages: Message[] = [
    { id: 'e1', role: 'error', content: 'boom', toolCalls: [], createdAt: 1 },
  ]
  deepStrictEqual(roundTrip(messages).messages, messages)
})

// decision 10: a hook-originated turn's provenance is persisted on the spine so
// the origin marker survives a reload (history stays honest about authorship).
test('round-trips a hook-originated turn origin + editedByUser', () => {
  const messages: Message[] = [
    {
      id: 'u1',
      role: 'user',
      content: 'finish the open todos before stopping',
      toolCalls: [],
      origin: { kind: 'hook', hookId: 'todo-closeout', event: 'stop' },
      editedByUser: true,
      createdAt: 1,
    },
  ]
  deepStrictEqual(roundTrip(messages).messages, messages)
})

// The prompt's starting repository state (HEAD commit + dirty flag) is
// captured at send time and must survive the spine round-trip untouched.
test('round-trips a prompt startingCommit + dirty flag', () => {
  const messages: Message[] = [
    {
      id: 'u1',
      role: 'user',
      content: 'fix the flaky test',
      toolCalls: [],
      startingCommit: 'a1b2c3d4e5f6',
      dirty: true,
      createdAt: 1,
    },
  ]
  deepStrictEqual(roundTrip(messages).messages, messages)
})

test('a message with no captured git state round-trips without the fields', () => {
  const messages: Message[] = [
    { id: 'u1', role: 'user', content: 'no git repo here', toolCalls: [], createdAt: 1 },
  ]
  const { spine } = explodeThread(messages, hash)
  const [line] = spine
  ok(line)
  strictEqual('startingCommit' in line, false)
  strictEqual('dirty' in line, false)
  deepStrictEqual(roundTrip(messages).messages, messages)
})

// `hookCards` is display-only (decision 17): derived from the spine `hook_run`
// lines at read time, never persisted via explode. A pure fold round-trip that
// starts without hookCards must not invent any.
test('the message explode path never persists derived hookCards', () => {
  const messages: Message[] = [
    { id: 'u1', role: 'user', content: 'hi', toolCalls: [], createdAt: 1 },
  ]
  const { spine } = explodeThread(messages, hash)
  // Nothing about the message line carries hook cards.
  const [line] = spine
  ok(line)
  deepStrictEqual(line.toolCalls, [])
  strictEqual('hookCards' in line, false)
})

function hookRun(id: string, overrides: Partial<SpineHookRunLine> = {}): SpineHookRunLine {
  return {
    v: SPINE_SCHEMA_VERSION,
    type: 'hook_run',
    id,
    event: 'stop',
    hookId: 'todo-closeout',
    executor: 'command',
    startedAt: 0,
    durationMs: 5,
    exitCode: 0,
    parseOk: true,
    decision: { permission: 'deny' },
    ...overrides,
  }
}

// decision 6 + 10 + 17: hook_run spine lines are attached to the message they
// fired within (the one that precedes them in the file) as display-only cards.
test('attachHookCards anchors hook runs to the preceding message', () => {
  const messages: Message[] = [
    { id: 'u1', role: 'user', content: 'go', toolCalls: [], createdAt: 1 },
    { id: 'a1', role: 'assistant', content: 'done', toolCalls: [], createdAt: 2 },
  ]
  const raw = [
    serializeSpineLine({
      v: SPINE_SCHEMA_VERSION,
      type: 'message',
      id: 'u1',
      role: 'user',
      content: { ref: 'messages/u1.md', sha256: 'x' },
      toolCalls: [],
    }),
    serializeSpineLine(hookRun('h1')),
    serializeSpineLine({
      v: SPINE_SCHEMA_VERSION,
      type: 'message',
      id: 'a1',
      role: 'assistant',
      content: { ref: 'messages/a1.md', sha256: 'y' },
      toolCalls: [],
    }),
  ].join('\n')

  const withCards = attachHookCards(messages, parseSpineEntries(raw))
  const first = withCards[0]
  ok(first)
  const cards = first.hookCards
  ok(cards)
  strictEqual(cards.length, 1)
  const card0 = cards[0]
  ok(card0)
  strictEqual(card0.status, 'deny')
  const second = withCards[1]
  ok(second)
  strictEqual(second.hookCards, undefined)
})

test('attachHookCards keeps orphan runs (no/absent anchor) on the first message', () => {
  const messages: Message[] = [
    { id: 'a1', role: 'assistant', content: 'x', toolCalls: [], createdAt: 1 },
  ]
  // A hook_run before any message line (anchor = null) and one anchored to a
  // deleted message id both fall onto the first message rather than vanish.
  const raw = [
    serializeSpineLine(hookRun('h-null')),
    serializeSpineLine({
      v: SPINE_SCHEMA_VERSION,
      type: 'message',
      id: 'a1',
      role: 'assistant',
      content: { ref: 'messages/a1.md', sha256: 'y' },
      toolCalls: [],
    }),
  ].join('\n')
  const withCards = attachHookCards(messages, parseSpineEntries(raw))
  const first = withCards[0]
  ok(first)
  const cards = first.hookCards
  ok(cards)
  strictEqual(cards.length, 1)
  const card0 = cards[0]
  ok(card0)
  strictEqual(card0.id, 'h-null')
})

test('attachHookCards is a no-op when there are no hook runs', () => {
  const messages: Message[] = [
    { id: 'a1', role: 'assistant', content: 'x', toolCalls: [], createdAt: 1 },
  ]
  const { spine } = explodeThread(messages, hash)
  const raw = spine.map((l) => serializeSpineLine(l)).join('\n')
  const same = attachHookCards(messages, parseSpineEntries(raw))
  strictEqual(same[0], messages[0])
})

/**
 * Records every ref the fold asks for, so a test can compare the fold's real
 * appetite against what {@link refsOfLine} advertises.
 */
function recordingResolverFor(files: FileToWrite[]): {
  resolve: RefResolver
  requested: Set<string>
} {
  const base = resolverFor(files)
  const requested = new Set<string>()
  return {
    resolve: (ref): string => {
      requested.add(ref)
      return base(ref)
    },
    requested,
  }
}

/** Collect refs the way the thread store's prefetch does — via `refsOfLine` only. */
function prefetchRefs(spine: SpineMessageLine[], files: FileToWrite[]): Set<string> {
  const map = new Map(files.map((f) => [f.ref, f.contents]))
  const out = new Set<string>()
  let frontier = [{ prefix: '', lines: spine }]
  while (frontier.length > 0) {
    const next: typeof frontier = []
    for (const { prefix, lines } of frontier) {
      for (const line of lines) {
        const { files: fileRefs, subagentDirs } = refsOfLine(line)
        for (const ref of fileRefs) out.add(prefix + ref)
        for (const dir of subagentDirs) {
          const eventsRef = `${prefix}${dir}events.jsonl`
          out.add(eventsRef)
          const raw = map.get(eventsRef)
          if (raw !== undefined) next.push({ prefix: prefix + dir, lines: parseSpine(raw) })
        }
      }
    }
    frontier = next
  }
  return out
}

// The thread store prefetches a thread's files asynchronously and then folds from
// memory. That only works while `refsOfLine` and the fold agree on which refs
// exist: a ref the fold wants but `refsOfLine` omits is never prefetched, and the
// fold throws `Missing thread file` — silently skipping the whole thread.
test('refsOfLine enumerates exactly the refs the fold resolves', () => {
  const messages: Message[] = [
    {
      id: 'u1',
      role: 'user',
      content: 'look at this',
      images: ['data:image/png;base64,aaaa'],
      attachments: [{ kind: 'file', label: 'notes.txt', content: 'attached snapshot' }],
      toolCalls: [],
      createdAt: 1,
    },
    {
      id: 'a1',
      role: 'assistant',
      content: 'exploring',
      reasoning: 'thinking about it',
      visualEvidence: [
        {
          id: 'evidence-ref-check',
          kind: 'screenshot',
          caption: 'Reference accounting.',
          createdAt: 2,
          toolCallId: 'tc0',
          assets: [
            {
              id: 'asset-ref-check',
              label: 'Screenshot',
              mimeType: 'image/png',
              width: 64,
              height: 64,
              capturedAt: 1,
              source: {
                kind: 'browser',
                viewId: 'tab-1',
                title: 'Preview',
                url: 'http://localhost/',
              },
              dataUrl: 'data:image/png;base64,ZXZpZGVuY2U=',
            },
          ],
        },
      ],
      toolCalls: [
        { id: 'tc0', name: 'read_file', args: { path: 'a' }, status: 'done', result: 'contents' },
        { id: 'tc1', name: 'noop', args: {}, status: 'done', result: null },
        // Spilled args are recognised by their message-scoped name, so the
        // prefetch must derive the same name the fold does.
        {
          id: 'tc-fat',
          name: 'run_shell',
          args: { command: 'x'.repeat(3000) },
          status: 'done',
          result: 'ok',
        },
        {
          id: 'tc2',
          name: 'explore',
          args: { prompt: 'find it' },
          status: 'done',
          result: 'summary',
          subagent: {
            id: 'sub1',
            kind: 'explore',
            status: 'done',
            prompt: 'find it',
            summary: 'found',
            messages: [
              {
                id: 'sm1',
                role: 'assistant',
                content: 'nested',
                toolCalls: [
                  {
                    id: 'stc1',
                    name: 'grep',
                    args: {},
                    status: 'done',
                    result: 'hit',
                    // A subagent of a subagent: the prefetch has to keep recursing.
                    subagent: {
                      id: 'sub2',
                      kind: 'explore',
                      status: 'done',
                      prompt: 'deeper',
                      summary: 'deeper still',
                      messages: [{ id: 'dm1', role: 'assistant', content: 'deep', toolCalls: [] }],
                    },
                  },
                ],
              },
            ],
          },
        },
      ],
      createdAt: 2,
    },
  ]

  const { spine, files } = explodeThread(messages, hash)
  const { resolve, requested } = recordingResolverFor(files)
  foldThread(meta(), spine, resolve, { hash })

  deepStrictEqual([...prefetchRefs(spine, files)].sort(), [...requested].sort())
})
