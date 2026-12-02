import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { networkInterfaces, tmpdir } from 'node:os'
import { join } from 'node:path'
import { $, browser, expect } from '@wdio/globals'
import { z } from 'zod'
import { decodeWithSchema, safeJsonParse } from '../../packages/std/src/safe-json.ts'
import { MOBILE_PORT as PORT } from '../../src/main/services/mobile/mobile-server.ts'
import { copseDataRoot, copseUserDataDir } from '../../src/main/services/storage/copse-paths.ts'
import { setComposerValue, submitComposer } from './helpers/composer.ts'
import { writeE2eEnv } from './helpers/e2e-env.ts'
import { expectAssistantReply, installMockScenario } from './helpers/mock-scenario.ts'
import { saveAppScreenshot } from './helpers/screenshot.ts'
import { turnHostPids } from './helpers/turn-host-processes.ts'
import {
  e2eWorkspaceDir,
  readSeededSettings,
  resetUserData,
  seedEmptyProject,
  seedStableWorkspace,
  writeSettings,
} from './helpers/seed-config.ts'

/**
 * R7's exit gate (`docs/plans/harness-worker-roadmap.md`): with "Keep the
 * phone connected after Copse closes" on, a paired phone reaches the profile's
 * turn host once the app has quit. The phone sees the turn that is still
 * running there and the approval it waits on, approves it, and the turn ends
 * in the host. A message the phone then sends runs there too, and the
 * relaunched app shows both.
 *
 * Turns run in the host, so the scripted scenario installed before the quit is
 * the host's to claim, including the phone's turn after it.
 */
const PROJECT_ID = 'e2e-turn-host-mobile'
const PROMPT = 'Run the check script, then tell me what it printed.'
const COMMAND = 'echo phone-approved-ok'
const REPLY = 'The check printed phone-approved-ok.'
const PHONE_PROMPT = 'Thanks. Anything else to do?'
const PHONE_REPLY = 'Nothing else: the check is the last step.'

const token = randomBytes(32).toString('hex')
const lan = join(copseDataRoot(), 'lan')
let origin = ''
let fixtureDir = ''

const fixtureAnswer = z.object({
  type: z.literal('request'),
  id: z.string(),
  ok: z.boolean(),
  error: z.string().optional(),
})

/**
 * Press the main window's close button through the e2e shell's fixture, as a
 * user closes Copse. The page's own `window.close()` skips the preventable
 * `close` event the app's quit handling runs on.
 */
async function pressCloseButton(): Promise<void> {
  const id = randomUUID()
  writeFileSync(join(fixtureDir, 'request.json'), JSON.stringify({ id, action: 'close' }))
  const answered = (): z.infer<typeof fixtureAnswer> | undefined => {
    const path = join(fixtureDir, 'events.jsonl')
    if (!existsSync(path)) return undefined
    return readFileSync(path, 'utf8')
      .split('\n')
      .flatMap((line) => {
        const event = safeJsonParse(line, decodeWithSchema(fixtureAnswer))
        return event === null ? [] : [event]
      })
      .find((event) => event.id === id)
  }
  await browser.waitUntil(() => answered() !== undefined, {
    timeout: 10_000,
    interval: 50,
    timeoutMsg: 'the shell fixture did not press the close button',
  })
  const answer = answered()
  assert.equal(answer?.ok, true, `close failed: ${answer?.error ?? ''}`)
}

/** A private IPv4 address of this machine on which the companion's own fixed port is free. */
async function availableAddress(): Promise<string | undefined> {
  const addresses = Object.values(networkInterfaces())
    .flatMap((entries) => entries ?? [])
    .filter(
      (entry) =>
        entry.family === 'IPv4' &&
        !entry.internal &&
        /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(entry.address),
    )
    .map((entry) => entry.address)
  // Another Copse may hold the port on one interface: only probe, never stop it.
  for (const address of addresses) {
    const available = await new Promise<boolean>((resolve) => {
      const probe = createServer()
      probe.once('error', () => {
        resolve(false)
      })
      probe.listen(PORT, address, () => {
        probe.close(() => {
          resolve(true)
        })
      })
    })
    if (available) return address
  }
  return undefined
}

const responseSchema = z
  .object({
    sessionId: z.string().optional(),
    ok: z.boolean().optional(),
    queued: z.boolean().optional(),
    error: z.string().optional(),
    runId: z.string().nullable().optional(),
    decisions: z.array(z.object({ id: z.string(), kind: z.string() })).optional(),
    messages: z.array(z.unknown()).optional(),
  })
  .loose()

/** One request from the paired phone; throws when nothing answers. */
function phone(path: string, body?: object): z.infer<typeof responseSchema> {
  const args = [
    '--silent',
    '--show-error',
    '--fail-with-body',
    '--noproxy',
    '*',
    '--max-time',
    '20',
    '--cacert',
    join(lan, 'ca.crt'),
    '-H',
    `Authorization: Bearer ${token}`,
    '-H',
    `Origin: ${origin}`,
  ]
  if (body) args.push('-H', 'Content-Type: application/json', '--data-binary', '@-')
  const output = execFileSync('/usr/bin/curl', [...args, `${origin}${path}`], {
    encoding: 'utf8',
    stdio: ['pipe', 'pipe', 'pipe'],
    ...(body ? { input: JSON.stringify(body) } : {}),
  })
  const parsed = safeJsonParse(output, decodeWithSchema(responseSchema))
  assert.ok(parsed, `the companion answered ${path} with JSON`)
  return parsed
}

/** Whether the phone gets an answer now, from whichever process serves it. */
function reachable(): string | null {
  try {
    return phone('/api/activity').sessionId ?? null
  } catch {
    return null
  }
}

function action(sessionId: string, payload: object): Record<string, unknown> {
  return {
    sessionId,
    issuedAt: Date.now(),
    requestId: randomUUID(),
    projectId: PROJECT_ID,
    ...payload,
  }
}

/** Running, and not a zombie its parent (the driver) has yet to reap. */
function alive(pid: number): boolean {
  try {
    process.kill(pid, 0)
  } catch {
    return false
  }
  try {
    return !/^\d+ \(.*\) Z/.test(readFileSync(`/proc/${String(pid)}/stat`, 'utf8'))
  } catch {
    return true
  }
}

function threadStatus(threadId: string): string | null {
  const path = join(e2eWorkspaceDir(), PROJECT_ID, threadId, 'meta.json')
  if (!existsSync(path)) return null
  return /"status"\s*:\s*"(\w+)"/.exec(readFileSync(path, 'utf8'))?.[1] ?? null
}

function hostLog(): string {
  const path = join(copseUserDataDir(), 'logs', 'turn-host.log')
  return existsSync(path) ? readFileSync(path, 'utf8') : ''
}

describe('the phone after Copse closes', function () {
  this.timeout(300_000)

  before(async () => {
    const address = await availableAddress()
    assert.ok(address, `this test needs a private IPv4 interface with port ${String(PORT)} free`)
    origin = `https://${address}:${String(PORT)}`
    fixtureDir = mkdtempSync(join(tmpdir(), 'copse-e2e-window-close-'))
    writeE2eEnv({ COPSE_E2E_NATIVE_ALERTS: fixtureDir })
    resetUserData()
    seedEmptyProject(seedStableWorkspace(), PROJECT_ID, {
      model: 'claude-sonnet-4-6',
      subagentsEnabled: false,
      // Every shell command asks, sandbox or not, so the approval is deterministic.
      autoRunSandboxCommands: false,
      turnsRunInHost: true,
    })
    writeSettings({ ...readSeededSettings(), mobileConnectedWhileClosed: true })
    // A phone paired before: the device record the app keeps, not a test flag.
    mkdirSync(lan, { recursive: true, mode: 0o700 })
    writeFileSync(join(lan, 'service.json'), JSON.stringify({ enabled: true, address }), {
      mode: 0o600,
    })
    writeFileSync(
      join(lan, 'devices.json'),
      JSON.stringify([
        {
          id: randomUUID(),
          label: 'Closed-app test phone',
          tokenHash: createHash('sha256').update(token).digest('hex'),
          createdAt: Date.now(),
          access: 'control',
        },
      ]),
      { mode: 0o600 },
    )
    await browser.reloadSession()
    await $('.prompt-input').waitForExist({ timeout: 60_000 })
  })

  after(() => {
    writeE2eEnv({ COPSE_E2E_NATIVE_ALERTS: undefined })
    if (fixtureDir !== '') rmSync(fixtureDir, { recursive: true, force: true })
    resetUserData()
  })

  it('approves a running turn and sends a message from the phone while Copse is closed', async () => {
    const scenario = await installMockScenario({
      title: 'Check run approved from the phone',
      turns: [
        {
          user: PROMPT,
          responses: [
            { toolCalls: [{ name: 'run_shell', args: { command: COMMAND } }] },
            {
              expectToolResults: [{ name: 'run_shell', includes: 'phone-approved-ok' }],
              text: REPLY,
            },
          ],
        },
        { user: PHONE_PROMPT, responses: [{ text: PHONE_REPLY }] },
      ],
    })
    const row = await $('.chat-row.selected').getElement()
    await row.waitForExist({ timeout: 30_000 })
    const threadId = await row.getAttribute('data-thread-id')
    assert.ok(threadId, 'a thread is selected')

    await setComposerValue(PROMPT)
    await submitComposer()
    await $('#approval-dialog').waitForDisplayed({ timeout: 30_000 })
    const hostPid = turnHostPids(copseUserDataDir()).at(-1)
    assert.ok(hostPid !== undefined, 'the turn runs in a host')

    // Quit with the turn waiting on its approval; it carries on in the host.
    const mainPid = await browser.execute(
      async () =>
        (await window.api.processManager.snapshot()).processes.find((entry) => entry.type === 'App')
          ?.pid ?? null,
    )
    assert.ok(mainPid !== null && mainPid > 1)
    await pressCloseButton()
    await browser.waitUntil(
      async () => {
        if (!alive(mainPid)) return true
        try {
          const confirm = $('#confirm-dialog')
          if (await confirm.isDisplayed()) await confirm.$('.confirm-dialog-confirm').click()
        } catch (error) {
          // The window can go before main has finished quitting.
          if (!/no such window|web view not found/.test(String(error))) throw error
        }
        return !alive(mainPid)
      },
      { timeout: 90_000, interval: 200, timeoutMsg: 'Copse did not quit when its window closed' },
    )
    assert.ok(alive(hostPid), 'the turn host stays up with the turn and the phone')

    // The host serves the phone once the app is gone.
    await browser.waitUntil(() => reachable() !== null, {
      timeout: 30_000,
      interval: 500,
      timeoutMsg: 'the host did not serve the phone',
    })
    const sessionId = reachable()
    assert.ok(sessionId !== null)
    assert.match(hostLog(), /serving Mobile Companion while Copse is closed/)

    // The phone sees the running turn and the approval it waits on.
    const waiting = phone(`/api/thread/${PROJECT_ID}/${threadId}`)
    // What the host did, should the turn not be where the phone expects it.
    const state = (): string =>
      `thread status ${String(threadStatus(threadId))}; host log tail:\n${hostLog().split('\n').slice(-25).join('\n')}`
    assert.ok(waiting.runId, `the phone sees the turn running (${state()})`)
    const approval = waiting.decisions?.find((decision) => decision.kind === 'approval')
    assert.ok(approval, `the phone sees the approval (${state()})`)
    assert.equal(
      phone(
        '/api/action',
        action(sessionId, {
          action: 'approval',
          threadId,
          decisionId: approval.id,
          approved: true,
        }),
      ).ok,
      true,
    )
    await browser.waitUntil(() => threadStatus(threadId) === 'idle', {
      timeout: 60_000,
      interval: 500,
      timeoutMsg: 'the approved turn did not finish in the host',
    })
    const finished = phone(`/api/thread/${PROJECT_ID}/${threadId}`)
    assert.ok(JSON.stringify(finished.messages).includes(REPLY), 'the phone reads the reply')
    assert.equal(finished.runId, null)

    // A message from the phone runs in the host too.
    const sent = phone(
      '/api/action',
      action(sessionId, { action: 'message', threadId, text: PHONE_PROMPT }),
    )
    assert.equal(sent.ok, true, sent.error ?? 'the phone message was refused')
    await browser.waitUntil(
      () =>
        hostLog().includes(`thread ${threadId}: phone message ended`) &&
        threadStatus(threadId) === 'idle',
      { timeout: 60_000, interval: 500, timeoutMsg: "the phone's turn did not finish in the host" },
    )
    assert.ok(
      JSON.stringify(phone(`/api/thread/${PROJECT_ID}/${threadId}`).messages).includes(PHONE_REPLY),
      "the phone reads its own turn's reply",
    )

    // The relaunched app takes the phone back and shows what happened while it was closed.
    await browser.reloadSession()
    await $(`.chat-row[data-thread-id="${threadId}"]`).waitForExist({ timeout: 60_000 })
    await $(`.chat-row[data-thread-id="${threadId}"]`).click()
    await expectAssistantReply(PHONE_REPLY)
    await expect($('.messages-list')).toHaveText(expect.stringContaining(REPLY))
    await expect($('.messages-list')).toHaveText(expect.stringContaining(PHONE_PROMPT))
    await scenario.waitForComplete(30_000)
    await browser.waitUntil(() => reachable() !== null, {
      timeout: 30_000,
      interval: 500,
      timeoutMsg: 'the relaunched app did not serve the phone',
    })
    await saveAppScreenshot('turn-host-mobile-after-relaunch.png')
  })
})
