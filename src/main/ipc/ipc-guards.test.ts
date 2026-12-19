import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { ipcFrame } from '../../../tests/helpers/ipc-frame.ts'
import { registerTrustedAppFrame, unregisterTrustedAppFrame } from '../windows/app-frames.ts'
import {
  INDEX_QUERY_PATTERN,
  IpcValidationError,
  approvalOpenProtectedSchema,
  assertMainFrameSender,
  estimateContextPayloadSchema,
  followUpContextSchema,
  isIndexQueryPattern,
  isMainFrameSender,
  isWindowMainFrameSender,
  keyProviderSchema,
  lmStudioDetectSchema,
  lmStudioDownloadSchema,
  lmStudioTestSchema,
  machineAgentRunSchema,
  parsePortKillArgs,
  parseIpcArgs,
  parseAcpAuthStatusArgs,
  projectIsActiveForSender,
  protectedHumanTurnDisplaySchema,
  vncDiscoveryHostSchema,
  vncTargetSchema,
  zHttpUrl,
  zModelId,
  zPrComposerCreateRequest,
  zProjectId,
  zThreadId,
} from './ipc-guards.ts'

describe('ipc-guards assertMainFrameSender', () => {
  it('accepts registered main and pop-out frames even after the boot window closes', () => {
    const frames = [ipcFrame(), ipcFrame()]
    const closedBootWindow = {
      isDestroyed: (): boolean => true,
      get webContents(): never {
        throw new Error('must not read a destroyed window')
      },
    }
    try {
      for (const frame of frames) {
        registerTrustedAppFrame(frame)
        assert.doesNotThrow(() => {
          assertMainFrameSender({ senderFrame: frame }, closedBootWindow)
        })
        assert.equal(isMainFrameSender({ senderFrame: frame }, closedBootWindow), true)
      }
    } finally {
      for (const frame of frames) unregisterTrustedAppFrame(frame)
    }
    for (const frame of frames) {
      assert.equal(isMainFrameSender({ senderFrame: frame }, closedBootWindow), false)
    }
  })

  it('rejects null, child, guest and unregistered frames while retaining the boot-window fallback', () => {
    const mainFrame = ipcFrame()
    const win = { isDestroyed: (): boolean => false, webContents: { mainFrame } }
    assert.doesNotThrow(() => {
      assertMainFrameSender({ senderFrame: mainFrame }, win)
    })
    for (const senderFrame of [null, ipcFrame(mainFrame), ipcFrame(), ipcFrame()]) {
      const event = { senderFrame }
      assert.throws(() => {
        assertMainFrameSender(event, win)
      }, IpcValidationError)
      assert.equal(isMainFrameSender(event, win), false, 'event-style rejection does not throw')
    }
  })

  it('never reads webContents of a closed boot window', () => {
    // Electron throws on `win.webContents` after destroy. With a second main
    // window still open, every request it sends must reach the trusted-frame
    // check rather than crash on the closed boot window the handlers captured.
    const closedBootWindow = {
      isDestroyed: (): boolean => true,
      get webContents(): never {
        throw new TypeError('Object has been destroyed')
      },
    }
    assert.throws(
      () => {
        assertMainFrameSender({ senderFrame: null }, closedBootWindow)
      },
      (err: unknown) => err instanceof IpcValidationError,
    )
  })
})

describe('protected shell chooser IPC arguments', () => {
  it('accepts one pending request ID and no permission options', () => {
    const id = '8b10b148-57c3-4823-86f2-3960bf108887'
    assert.equal(parseIpcArgs(approvalOpenProtectedSchema, [id]), id)
    for (const args of [[], ['not-an-id'], [[id]], [id, 'turn-tree']]) {
      assert.throws(() => parseIpcArgs(approvalOpenProtectedSchema, args), IpcValidationError)
    }
  })
})

describe('project-scoped artifact IPC', () => {
  it("accepts only the asking window's active project", () => {
    assert.equal(projectIsActiveForSender('project-1', 'project-1'), true)
    assert.equal(projectIsActiveForSender('project-1', 'project-2'), false)
    assert.equal(projectIsActiveForSender(null, 'project-1'), false)
  })
})

describe('protected human display hints', () => {
  it('does not impose composer attachment-count limits on display-only metadata', () => {
    const attachments = Array.from({ length: 12 }, (_, index) => ({
      kind: 'file' as const,
      label: `file-${String(index)}.txt`,
      content: 'display snapshot',
    }))
    const parsed = protectedHumanTurnDisplaySchema.safeParse({
      messageId: 'optimistic',
      snapshot: { content: 'visible prompt', attachments },
    })

    assert.equal(parsed.success, true)
    assert.deepEqual(parsed.data?.snapshot?.attachments, attachments)
  })

  it('accepts inline placement but rejects a renderer-forged canonical projection', () => {
    const attachment = {
      kind: 'paste' as const,
      label: 'Notes',
      content: 'snapshot',
      placement: 'inline' as const,
    }
    const display = {
      messageId: 'optimistic',
      snapshot: { content: `Prompt ${String.fromCodePoint(0xfffc)}`, attachments: [attachment] },
    }

    assert.deepEqual(protectedHumanTurnDisplaySchema.parse(display)?.snapshot?.attachments, [
      attachment,
    ])
    assert.equal(
      protectedHumanTurnDisplaySchema.safeParse({
        ...display,
        snapshot: {
          ...display.snapshot,
          attachments: [{ ...attachment, projection: 'canonical-block' }],
        },
      }).success,
      false,
    )
  })
})

describe('ipc-guards designated utility owner', () => {
  it('requires both the designated WebContents and its exact main frame', () => {
    const frame = ipcFrame()
    const contents = { mainFrame: frame }
    const win: Parameters<typeof assertMainFrameSender>[1] = {
      isDestroyed: () => false,
      webContents: contents,
    }
    assert.equal(isWindowMainFrameSender({ sender: contents, senderFrame: frame }, win), true)
    for (const event of [
      { sender: contents, senderFrame: null },
      { sender: contents, senderFrame: ipcFrame(frame) },
      { sender: { mainFrame: ipcFrame() }, senderFrame: frame },
      { sender: { mainFrame: ipcFrame() }, senderFrame: ipcFrame() },
    ]) {
      assert.equal(isWindowMainFrameSender(event, win), false)
    }
    assert.equal(isWindowMainFrameSender({ sender: contents, senderFrame: frame }, null), false)
    assert.equal(
      isWindowMainFrameSender(
        { sender: contents, senderFrame: frame },
        {
          isDestroyed: () => true,
          get webContents(): never {
            throw new Error('destroyed')
          },
        },
      ),
      false,
    )
  })
})

describe('ipc-guards ports:kill arguments', () => {
  it('decodes one positional port instead of treating it as a one-item tuple', () => {
    assert.equal(parsePortKillArgs([43177]), 43177)
    assert.throws(() => parsePortKillArgs([[43177]]))
    assert.throws(() => parsePortKillArgs([43177, 43178]))
  })
})

describe('ipc-guards VNC targets', () => {
  it('accepts loopback and configured SSH-host shapes', () => {
    assert.equal(vncTargetSchema.safeParse({ kind: 'loopback', port: 5901 }).success, true)
    assert.equal(
      vncTargetSchema.safeParse({ kind: 'ssh', hostId: 'build-box', remotePort: 5901 }).success,
      true,
    )
    assert.equal(
      vncTargetSchema.safeParse({
        kind: 'network',
        host: '192.168.1.20',
        port: 5900,
        confirmedUnencrypted: true,
      }).success,
      true,
    )
    assert.equal(vncDiscoveryHostSchema.safeParse({ kind: 'local' }).success, true)
    assert.equal(
      vncDiscoveryHostSchema.safeParse({ kind: 'ssh', hostId: 'build-box' }).success,
      true,
    )
  })

  it('rejects unconfirmed network targets and unsafe SSH host ids', () => {
    assert.equal(
      vncTargetSchema.safeParse({ kind: 'direct', host: 'example.com', port: 5901 }).success,
      false,
    )
    assert.equal(
      vncTargetSchema.safeParse({
        kind: 'network',
        host: '192.168.1.20',
        port: 5900,
        confirmedUnencrypted: false,
      }).success,
      false,
    )
    assert.equal(
      vncDiscoveryHostSchema.safeParse({ kind: 'ssh', hostId: '../host' }).success,
      false,
    )
  })
})

describe('ipc-guards index query', () => {
  it('accepts normal search substrings', () => {
    assert.match('foo-bar.ts', INDEX_QUERY_PATTERN)
    assert.equal(isIndexQueryPattern('foo-bar.ts'), true)
  })

  it('rejects glob metacharacters', () => {
    assert.equal(isIndexQueryPattern('{a,b}'), false)
    assert.equal(isIndexQueryPattern('**'), false)
  })
})

describe('ipc-guards zThreadId', () => {
  it('accepts safe thread ids', () => {
    assert.equal(zThreadId.safeParse('thread-123').success, true)
    assert.equal(zThreadId.safeParse('abc_DEF-09').success, true)
  })

  it('rejects key-injection and out-of-range ids', () => {
    assert.equal(zThreadId.safeParse('').success, false)
    assert.equal(zThreadId.safeParse('a:b').success, false)
    assert.equal(zThreadId.safeParse('../etc').success, false)
    assert.equal(zThreadId.safeParse('llm-history:x').success, false)
    assert.equal(zThreadId.safeParse('a'.repeat(129)).success, false)
  })
})

describe('ipc-guards zProjectId', () => {
  it('accepts opaque project ids used as store directory names', () => {
    assert.equal(zProjectId.safeParse('project-123').success, true)
    assert.equal(zProjectId.safeParse('abc_DEF-09').success, true)
  })

  it('rejects values that could escape the project store', () => {
    assert.equal(zProjectId.safeParse('../target').success, false)
    assert.equal(zProjectId.safeParse('nested/project').success, false)
    assert.equal(zProjectId.safeParse('/absolute/path').success, false)
    assert.equal(zProjectId.safeParse('').success, false)
    assert.equal(zProjectId.safeParse('a'.repeat(129)).success, false)
  })
})

describe('ipc-guards zHttpUrl', () => {
  it('accepts http(s) urls including loopback', () => {
    assert.equal(zHttpUrl.safeParse('http://localhost:1234/v1').success, true)
    assert.equal(zHttpUrl.safeParse('https://example.com').success, true)
  })

  it('rejects non-http schemes and non-urls', () => {
    assert.equal(zHttpUrl.safeParse('file:///etc/passwd').success, false)
    assert.equal(zHttpUrl.safeParse('ftp://host/x').success, false)
    assert.equal(zHttpUrl.safeParse('not a url').success, false)
  })
})

describe('ipc-guards lmstudio schemas', () => {
  it('parses a test tuple with optional api key', () => {
    assert.deepEqual(lmStudioTestSchema.parse(['http://localhost:1234/v1', undefined]), [
      'http://localhost:1234/v1',
      undefined,
    ])
    assert.equal(lmStudioTestSchema.safeParse(['ws://x', 'k']).success, false)
  })

  it('allows an optional url for detect', () => {
    assert.equal(lmStudioDetectSchema.safeParse([undefined, undefined]).success, true)
    assert.equal(lmStudioDetectSchema.safeParse(['file:///x', undefined]).success, false)
  })

  it('requires a bounded model id for download', () => {
    assert.equal(zModelId.safeParse('qwen2.5-coder').success, true)
    assert.equal(zModelId.safeParse('').success, false)
    assert.equal(lmStudioDownloadSchema.safeParse(['m', undefined, undefined]).success, true)
    assert.equal(lmStudioDownloadSchema.safeParse(['', undefined, undefined]).success, false)
  })
})

describe('ipc-guards agent payload schemas', () => {
  it('validates estimate-context payloads, rejecting wrong shapes', () => {
    assert.equal(estimateContextPayloadSchema.safeParse({}).success, true)
    assert.equal(
      estimateContextPayloadSchema.safeParse({ draftText: 'hi', imageCount: 2 }).success,
      true,
    )
    assert.equal(estimateContextPayloadSchema.safeParse({ imageCount: 'two' }).success, false)
    assert.equal(estimateContextPayloadSchema.safeParse(null).success, false)
    // Per-thread model override is accepted so the estimate uses the thread's model.
    assert.equal(estimateContextPayloadSchema.safeParse({ model: 'claude-opus-4-8' }).success, true)
    assert.equal(estimateContextPayloadSchema.safeParse({ model: 42 }).success, false)
  })

  it('validates follow-up context shape', () => {
    assert.equal(
      followUpContextSchema.safeParse({
        userMessage: 'u',
        assistantMessage: 'a',
        toolNames: ['bash'],
      }).success,
      true,
    )
    assert.equal(
      followUpContextSchema.safeParse({
        userMessage: 'u',
        assistantMessage: 'a',
        toolNames: [],
        openTodos: ['Write tests'],
      }).success,
      true,
    )
    assert.equal(followUpContextSchema.safeParse({ userMessage: 'u' }).success, false)
    assert.equal(followUpContextSchema.safeParse('nope').success, false)
    // A runaway plan must not ride through the IPC guard unbounded.
    assert.equal(
      followUpContextSchema.safeParse({
        userMessage: 'u',
        assistantMessage: 'a',
        toolNames: [],
        openTodos: Array.from({ length: 21 }, () => 'item'),
      }).success,
      false,
    )
  })

  it('pins machine continuations to a bounded thread, epoch, payload, and display', () => {
    const request = {
      projectId: 'project-1',
      threadId: 'thread-1',
      operationId: 'git-recovery:1',
      turnTreeId: 'tree-1',
      payload: '{"content":"continue"}',
      display: {
        content: 'Continue after Git recovery.',
        attachments: [{ kind: 'shell', label: 'Git recovery', content: 'done' }],
        startingCommit: 'a'.repeat(40),
        dirty: true,
      },
    }

    assert.equal(machineAgentRunSchema.safeParse(request).success, true)
    assert.equal(machineAgentRunSchema.safeParse({ ...request, turnTreeId: '' }).success, false)
    assert.equal(
      machineAgentRunSchema.safeParse({
        ...request,
        display: { ...request.display, startingCommit: '../HEAD' },
      }).success,
      false,
    )
  })
})

describe('ipc-guards gh:create-pr-for-thread request', () => {
  it("accepts the dialog's title, body and draft flag", () => {
    const parsed = zPrComposerCreateRequest.safeParse({
      title: 'Roll up tool activity',
      body: 'Groups a run under its anchor message.',
      draft: true,
    })
    assert.equal(parsed.success, true)
    assert.deepEqual(parsed.data, {
      title: 'Roll up tool activity',
      body: 'Groups a run under its anchor message.',
      draft: true,
    })
    assert.equal(zPrComposerCreateRequest.safeParse({ title: 'Just a title' }).success, true)
  })

  it('never lets an empty or whitespace title through', () => {
    assert.equal(zPrComposerCreateRequest.safeParse({ title: '' }).success, false)
    assert.equal(zPrComposerCreateRequest.safeParse({ title: '   ' }).success, false)
    assert.equal(zPrComposerCreateRequest.safeParse({}).success, false)
  })

  it('drops the target and branch fields the renderer must not choose', () => {
    // The channel has no approval gate, so the main process resolves the
    // repository and branches from the thread's checkout. Anything a renderer
    // sends for them is stripped rather than forwarded to `gh pr create`.
    const parsed = zPrComposerCreateRequest.safeParse({
      title: 'Fix the footer',
      owner: 'someone-else',
      repo: 'their-repo',
      head: 'evil',
      base: 'main',
    })
    assert.equal(parsed.success, true)
    assert.deepEqual(parsed.data, { title: 'Fix the footer' })
  })

  it('bounds the title and body', () => {
    assert.equal(zPrComposerCreateRequest.safeParse({ title: 'x'.repeat(301) }).success, false)
    assert.equal(
      zPrComposerCreateRequest.safeParse({ title: 't', body: 'x'.repeat(20_001) }).success,
      false,
    )
  })
})

describe('ACP auth-status IPC payload', () => {
  it('accepts a single bounded array and rejects malformed or oversized input', () => {
    assert.deepEqual(parseAcpAuthStatusArgs([['codex-acp', 'claude-acp']]), [
      'codex-acp',
      'claude-acp',
    ])
    assert.deepEqual(parseAcpAuthStatusArgs([[]]), [])
    for (const args of [
      ['codex-acp'],
      [[['codex-acp']]],
      [[null]],
      [[42]],
      [['']],
      [['x'.repeat(129)]],
      [Array(33).fill('codex-acp')],
    ]) {
      assert.throws(() => parseAcpAuthStatusArgs(args), IpcValidationError)
    }
  })
})

describe('ipc-guards key provider slugs', () => {
  it('refuses the Copse machines namespace, which only its own confirmed channel writes', () => {
    assert.equal(keyProviderSchema.safeParse('openai').success, true)
    assert.equal(keyProviderSchema.safeParse('my-copse-machines-proxy').success, true)
    assert.equal(keyProviderSchema.safeParse('copse-machines-scaleway').success, false)
  })
})
