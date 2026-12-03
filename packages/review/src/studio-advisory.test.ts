import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { HEADLESS_EXIT } from '@copse/agent/headless-contract.ts'
import { safeJsonParse } from '@copse/std/safe-json.ts'
import type { CliIo, main } from './cli.ts'
import type { LocalModelProbe } from './local-model-probe.ts'
import { studioAdvisoryMain } from './studio-advisory.ts'

const base = '1'.repeat(40)
const head = '2'.repeat(40)
const args = ['--base', base, '--head', head]
const model = 'google/gemma-4-31b'
const found: LocalModelProbe = {
  status: 'found',
  info: {
    server: 'lmstudio',
    model,
    loaded: true,
    loadedContextLength: 32768,
    maxContextLength: 32768,
    vision: true,
    quantization: '4bit',
    format: 'mlx',
    architecture: 'gemma4',
  },
}

function capture(): { io: CliIo; json: () => unknown } {
  let stdout = ''
  return {
    io: {
      cwd: '/fixture',
      env: {
        PATH: '/bin',
        LM_STUDIO_URL: 'https://remote.invalid',
        OPENROUTER_API_KEY: 'not-used',
      },
      stdout: (value: string): void => {
        stdout += value
      },
      stderr: (): void => {},
    },
    json: (): unknown => safeJsonParse(stdout),
  }
}

function report(
  outcome: string,
  stopReason: string,
  execute = false,
  headCommit = head,
): Record<string, unknown> {
  return {
    stage0: {
      baseRef: base,
      headCommit,
      dirtyWorkingTree: false,
      execution: { decision: { execute } },
    },
    reviews: [{ model, lens: 'ux-sanity', outcome, stopReason, completion: {} }],
    findings: [],
    verification: null,
  }
}

describe('Studio advisory review', () => {
  it('pins the trusted entry point to loopback, Gemma, and no execution or publication', async () => {
    const out = capture()
    const review: typeof main = async (argv, io) => {
      assert.deepEqual(argv.slice(0, 11), [
        '--base',
        base,
        '--head',
        head,
        '--foreign',
        '--backend',
        'host',
        '--no-verify',
        '--provider',
        'lmstudio',
        '--base-url',
      ])
      assert.equal(argv[11], 'http://127.0.0.1:1234/v1')
      assert.equal(argv[13], model)
      assert.equal(argv[15], 'ux-sanity')
      assert.ok(!argv.some((arg) => /^(--post-|--read-pr|--allow-unisolated)/.test(arg)))
      assert.equal(io.env['OPENROUTER_API_KEY'], undefined)
      assert.equal(io.env['LM_STUDIO_URL'], undefined)
      io.stdout(JSON.stringify(report('completed', 'end_turn')))
      return HEADLESS_EXIT.APPROVAL_REQUIRED
    }
    assert.equal(await studioAdvisoryMain(args, out.io, { probe: async () => found, review }), 0)
    assert.deepEqual(out.json(), {
      version: 1,
      kind: 'studio-ux-advisory',
      authoritative: false,
      screenshotCoverage: 'not-attested',
      model,
      lens: 'ux-sanity',
      endpoint: 'http://127.0.0.1:1234/v1',
      requestedBase: base,
      requestedHead: head,
      budgetChars: 24000,
      maxSteps: 24,
      status: 'completed',
      local: found.info,
      report: report('completed', 'end_turn'),
    })
  })

  it('reports an unloaded model or unavailable Studio instead of selecting a fallback', async () => {
    for (const state of [
      { status: 'unknown', reason: 'offline' } satisfies LocalModelProbe,
      { ...found, info: { ...found.info, loaded: false } } satisfies LocalModelProbe,
      { ...found, info: { ...found.info, loadedContextLength: 4096 } } satisfies LocalModelProbe,
    ]) {
      const out = capture()
      assert.equal(
        await studioAdvisoryMain(args, out.io, {
          probe: async () => state,
          review: async () => assert.fail('should not invoke reviewer'),
        }),
        HEADLESS_EXIT.USAGE,
      )
      assert.match(JSON.stringify(out.json()), /"status":"unavailable"/)
    }
  })

  it('does not confuse an incomplete or mismatched report with a clean finding list', async () => {
    for (const payload of [
      report('failed', 'error'),
      report('completed', 'max_steps'),
      report('completed', 'end_turn', true),
      report('completed', 'end_turn', false, base),
    ]) {
      const out = capture()
      assert.equal(
        await studioAdvisoryMain(args, out.io, {
          probe: async () => found,
          review: async (_argv, io) => {
            io.stdout(JSON.stringify(payload))
            return HEADLESS_EXIT.APPROVAL_REQUIRED
          },
        }),
        HEADLESS_EXIT.FAILURE,
      )
      assert.match(JSON.stringify(out.json()), /"status":"incomplete"/)
    }
  })

  it('rejects flags that could select another model, endpoint, or publication path', async () => {
    const out = capture()
    for (const flag of ['--base-url', '--model', '--post-review', '--read-pr']) {
      assert.equal(
        await studioAdvisoryMain([...args, flag, 'override'], out.io, {
          probe: async () => assert.fail('should not probe'),
        }),
        HEADLESS_EXIT.USAGE,
      )
    }
  })
})
