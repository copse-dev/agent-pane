import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { networkInterfaces, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { $, browser, expect } from '@wdio/globals'
import { z } from 'zod'
import { decodeWithSchema, safeJsonParse } from '../../packages/std/src/safe-json.ts'
import { MOBILE_PORT as PORT } from '../../src/main/services/mobile/mobile-server.ts'
import { remoteStateSchema } from '../../src/shared/remote-interface.ts'
import { copseDataRoot, copseUserDataDir } from '../../src/main/services/storage/copse-paths.ts'
import { setComposerValue, submitComposer } from './helpers/composer.ts'
import { pressCloseButton } from './helpers/close-button.ts'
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
 * The first case runs turns in the host (`turnsRunInHost`), so the scripted
 * scenario installed before the quit is the host's to claim. The second runs
 * them in the app, as most users have it: the quit starts the host for the
 * phone, and the phone's turn and its approval run there, with its scenario
 * seeded through `COPSE_E2E_HOST_SCENARIOS`.
 *
 * The third is R9's exit gate: a browser paired to a closed Copse loads the
 * shared chat (`/remote/`) from the host, reads an existing chat through it,
 * starts a new chat, approves the command that chat asks to run and reads the
 * answer. The relaunched app shows both chats with each message once.
 */
const PROJECT_ID = 'e2e-turn-host-mobile'
const PROMPT = 'Run the check script, then tell me what it printed.'
const COMMAND = 'echo phone-approved-ok'
const REPLY = 'The check printed phone-approved-ok.'
const PHONE_PROMPT = 'Thanks. Anything else to do?'
const PHONE_REPLY = 'Nothing else: the check is the last step.'
const FIRST_PROMPT = 'Say hello before I go.'
const FIRST_REPLY = 'Hello. I will be here.'
const PHONE_COMMAND_PROMPT = 'Run the check script from the phone.'
const PHONE_COMMAND = 'echo phone-turn-approved'
const PHONE_COMMAND_REPLY = 'The check printed phone-turn-approved.'
const NEW_CHAT_PROMPT = 'New chat from the browser: run the check script.'
const NEW_CHAT_COMMAND = 'echo browser-chat-approved'
const NEW_CHAT_REPLY = 'The check printed browser-chat-approved.'

const token = randomBytes(32).toString('hex')
/** A second paired device, allowed only to read. */
const readOnlyToken = randomBytes(32).toString('hex')
/** A device whose pairing was revoked: its token is no longer on the list. */
const revokedToken = randomBytes(32).toString('hex')
const lan = join(copseDataRoot(), 'lan')
let origin = ''
let fixtureDir = ''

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

/** One request from the paired phone, as text; throws when nothing answers. */
function phoneText(path: string, body?: object): string {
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
  return execFileSync('/usr/bin/curl', [...args, `${origin}${path}`], {
    encoding: 'utf8',
    stdio: ['pipe', 'pipe', 'pipe'],
    // The page's script bundle is several megabytes.
    maxBuffer: 64 * 1024 * 1024,
    ...(body ? { input: JSON.stringify(body) } : {}),
  })
}

/** One request with this device's token: its HTTP status and body, whatever the status. */
function requestWith(
  deviceToken: string,
  path: string,
  body?: object,
): { status: number; body: string } {
  const args = [
    '--silent',
    '--noproxy',
    '*',
    '--max-time',
    '20',
    '--write-out',
    '\n%{http_code}',
    '--cacert',
    join(lan, 'ca.crt'),
    '-H',
    `Authorization: Bearer ${deviceToken}`,
    '-H',
    `Origin: ${origin}`,
  ]
  if (body) args.push('-H', 'Content-Type: application/json', '--data-binary', '@-')
  const out = execFileSync('/usr/bin/curl', [...args, `${origin}${path}`], {
    encoding: 'utf8',
    stdio: ['pipe', 'pipe', 'pipe'],
    ...(body ? { input: JSON.stringify(body) } : {}),
  })
  const split = out.lastIndexOf('\n')
  return { status: Number(out.slice(split + 1)), body: out.slice(0, split) }
}

function statusWith(deviceToken: string, path: string, body?: object): number {
  return requestWith(deviceToken, path, body).status
}

/** One request from the paired phone; throws when nothing answers. */
function phone(path: string, body?: object): z.infer<typeof responseSchema> {
  const parsed = safeJsonParse(phoneText(path, body), decodeWithSchema(responseSchema))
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

/** A fresh profile with Mobile Companion on, one phone paired, and the switch on. */
async function seedProfile(
  turnsRunInHost: boolean,
  extraEnv: Record<string, string> = {},
): Promise<void> {
  // An earlier describe's relaunched app holds the port on the address it
  // found: the relaunch below replaces that app, so the address is reused.
  const address = origin !== '' ? new URL(origin).hostname : await availableAddress()
  assert.ok(address, `this test needs a private IPv4 interface with port ${String(PORT)} free`)
  origin = `https://${address}:${String(PORT)}`
  fixtureDir = mkdtempSync(join(tmpdir(), 'copse-e2e-window-close-'))
  writeE2eEnv({ COPSE_E2E_NATIVE_ALERTS: fixtureDir, ...extraEnv })
  resetUserData()
  // The host log names every host the profile started; an earlier describe's
  // host is gone once the fixture is applied, so start its record afresh too.
  rmSync(join(copseUserDataDir(), 'logs', 'turn-host.log'), { force: true })
  seedEmptyProject(seedStableWorkspace(), PROJECT_ID, {
    model: 'claude-sonnet-4-6',
    subagentsEnabled: false,
    // Every shell command asks, sandbox or not, so the approval is deterministic.
    autoRunSandboxCommands: false,
    turnsRunInHost,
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
      {
        id: randomUUID(),
        label: 'Read-only test browser',
        tokenHash: createHash('sha256').update(readOnlyToken).digest('hex'),
        createdAt: Date.now(),
        access: 'read',
      },
    ]),
    { mode: 0o600 },
  )
  await browser.reloadSession()
  await $('.prompt-input').waitForExist({ timeout: 60_000 })
}

function cleanUp(): void {
  writeE2eEnv({ COPSE_E2E_NATIVE_ALERTS: undefined, COPSE_E2E_HOST_SCENARIOS: undefined })
  if (fixtureDir !== '') rmSync(fixtureDir, { recursive: true, force: true })
  fixtureDir = ''
  resetUserData()
}

describe('the phone after Copse closes, with turns in the host', function () {
  this.timeout(300_000)

  before(async () => {
    await seedProfile(true)
  })

  after(cleanUp)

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
    await pressCloseButton(fixtureDir)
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
    // A new listener has a new session: the host's has closed and the app's answers.
    await browser.waitUntil(
      () => {
        const served = reachable()
        return served !== null && served !== sessionId
      },
      {
        timeout: 30_000,
        interval: 500,
        timeoutMsg: 'the relaunched app did not take the phone back from the host',
      },
    )
    await saveAppScreenshot('turn-host-mobile-after-relaunch.png')
  })
})

describe('the phone after Copse closes, with turns in the app', function () {
  this.timeout(300_000)

  let scenarios = ''

  before(async () => {
    scenarios = join(mkdtempSync(join(tmpdir(), 'copse-e2e-phone-scenarios-')), 'scenarios.json')
    writeFileSync(
      scenarios,
      JSON.stringify([
        {
          scenarioId: 'phone-turn',
          scenario: {
            title: 'Check run started and approved from the phone',
            turns: [
              {
                user: PHONE_COMMAND_PROMPT,
                responses: [
                  { toolCalls: [{ name: 'run_shell', args: { command: PHONE_COMMAND } }] },
                  {
                    expectToolResults: [{ name: 'run_shell', includes: 'phone-turn-approved' }],
                    text: PHONE_COMMAND_REPLY,
                  },
                ],
              },
            ],
          },
        },
      ]),
    )
    await seedProfile(false, { COPSE_E2E_HOST_SCENARIOS: scenarios })
  })

  after(() => {
    cleanUp()
    if (scenarios !== '') rmSync(dirname(scenarios), { recursive: true, force: true })
  })

  it('starts the host at the quit, and runs and approves a phone turn there', async () => {
    // A turn in the app first, so the thread is set up.
    const firstTurn = await installMockScenario({
      title: 'Hello before the quit',
      turns: [{ user: FIRST_PROMPT, responses: [{ text: FIRST_REPLY }] }],
    })
    const row = await $('.chat-row.selected').getElement()
    await row.waitForExist({ timeout: 30_000 })
    const threadId = await row.getAttribute('data-thread-id')
    assert.ok(threadId, 'a thread is selected')
    await setComposerValue(FIRST_PROMPT)
    await submitComposer()
    await expectAssistantReply(FIRST_REPLY)
    await browser.waitUntil(() => threadStatus(threadId) === 'idle', { timeout: 30_000 })
    // Checked now: the quit below takes the app's scenarios with it.
    await firstTurn.assertComplete()
    assert.deepEqual(turnHostPids(copseUserDataDir()), [], 'turns run in the app: no host yet')

    const mainPid = await browser.execute(
      async () =>
        (await window.api.processManager.snapshot()).processes.find((entry) => entry.type === 'App')
          ?.pid ?? null,
    )
    assert.ok(mainPid !== null && mainPid > 1)
    await pressCloseButton(fixtureDir)
    await browser.waitUntil(() => !alive(mainPid), {
      timeout: 90_000,
      interval: 200,
      timeoutMsg: 'Copse did not quit when its window closed',
    })

    // The quit started the profile's host, which serves the phone.
    await browser.waitUntil(() => reachable() !== null, {
      timeout: 60_000,
      interval: 500,
      timeoutMsg: 'the host started at the quit did not serve the phone',
    })
    const sessionId = reachable()
    assert.ok(sessionId !== null)
    assert.match(hostLog(), /serving Mobile Companion while Copse is closed/)

    // A message from the phone runs in the host, and its approval goes to the phone.
    const sent = phone(
      '/api/action',
      action(sessionId, { action: 'message', threadId, text: PHONE_COMMAND_PROMPT }),
    )
    assert.equal(sent.ok, true, sent.error ?? 'the phone message was refused')
    const state = (): string =>
      `thread status ${String(threadStatus(threadId))}; host log tail:\n${hostLog().split('\n').slice(-25).join('\n')}`
    let approvalId = ''
    await browser.waitUntil(
      () => {
        const decision = phone(`/api/thread/${PROJECT_ID}/${threadId}`).decisions?.find(
          (entry) => entry.kind === 'approval',
        )
        approvalId = decision?.id ?? ''
        return approvalId !== ''
      },
      { timeout: 60_000, interval: 500, timeoutMsg: `the phone saw no approval (${state()})` },
    )
    assert.equal(
      phone(
        '/api/action',
        action(sessionId, { action: 'approval', threadId, decisionId: approvalId, approved: true }),
      ).ok,
      true,
    )
    await browser.waitUntil(
      () =>
        hostLog().includes(`thread ${threadId}: phone message ended`) &&
        threadStatus(threadId) === 'idle',
      {
        timeout: 60_000,
        interval: 500,
        timeoutMsg: `the phone's turn did not finish (${state()})`,
      },
    )
    assert.ok(
      JSON.stringify(phone(`/api/thread/${PROJECT_ID}/${threadId}`).messages).includes(
        PHONE_COMMAND_REPLY,
      ),
      "the phone reads its turn's reply",
    )

    // The relaunched app takes the phone back and shows the phone's turn.
    await browser.reloadSession()
    await $(`.chat-row[data-thread-id="${threadId}"]`).waitForExist({ timeout: 60_000 })
    await $(`.chat-row[data-thread-id="${threadId}"]`).click()
    await expectAssistantReply(PHONE_COMMAND_REPLY)
    // A new listener has a new session: the host's has closed and the app's answers.
    await browser.waitUntil(
      () => {
        const served = reachable()
        return served !== null && served !== sessionId
      },
      {
        timeout: 30_000,
        interval: 500,
        timeoutMsg: 'the relaunched app did not take the phone back from the host',
      },
    )
  })
})

describe('the shared chat in a browser after Copse closes', function () {
  this.timeout(300_000)

  let scenarios = ''

  before(async () => {
    scenarios = join(mkdtempSync(join(tmpdir(), 'copse-e2e-shared-chat-')), 'scenarios.json')
    writeFileSync(
      scenarios,
      JSON.stringify([
        {
          scenarioId: 'browser-new-chat',
          scenario: {
            title: 'New chat started and approved from the browser',
            turns: [
              {
                user: NEW_CHAT_PROMPT,
                responses: [
                  { toolCalls: [{ name: 'run_shell', args: { command: NEW_CHAT_COMMAND } }] },
                  {
                    expectToolResults: [{ name: 'run_shell', includes: 'browser-chat-approved' }],
                    text: NEW_CHAT_REPLY,
                  },
                ],
              },
            ],
          },
        },
      ]),
    )
    await seedProfile(false, { COPSE_E2E_HOST_SCENARIOS: scenarios })
  })

  after(() => {
    cleanUp()
    if (scenarios !== '') rmSync(dirname(scenarios), { recursive: true, force: true })
  })

  /** The user messages the open chat shows, in order. */
  async function userMessages(): Promise<string[]> {
    return browser.execute(() =>
      Array.from(document.querySelectorAll('.messages-list .msg-user'), (node) =>
        node.textContent.trim(),
      ),
    )
  }

  /** The replies the open chat shows, in order. */
  async function replies(): Promise<string[]> {
    return browser.execute(() =>
      Array.from(document.querySelectorAll('.messages-list .msg-assistant'), (node) =>
        node.textContent.trim(),
      ),
    )
  }

  /** The shared chat's state for one chat, as `/remote/` polls it. */
  function sharedThread(threadId: string): string {
    const query = new URLSearchParams({ project: PROJECT_ID, thread: threadId })
    const state = safeJsonParse(
      phoneText(`/api/remote/state?${query.toString()}`),
      decodeWithSchema(remoteStateSchema),
    )
    assert.ok(state, 'the shared chat state parses')
    const thread = state.views
      .find((view) => view.projectId === PROJECT_ID)
      ?.threads.find((entry) => entry.id === threadId)
    return thread === undefined ? '' : JSON.stringify(thread.messages)
  }

  it('opens a chat, starts one and approves its command from the shared chat', async () => {
    const firstTurn = await installMockScenario({
      title: 'Hello before the quit',
      turns: [{ user: FIRST_PROMPT, responses: [{ text: FIRST_REPLY }] }],
    })
    const row = await $('.chat-row.selected').getElement()
    await row.waitForExist({ timeout: 30_000 })
    const threadId = await row.getAttribute('data-thread-id')
    assert.ok(threadId, 'a thread is selected')
    await setComposerValue(FIRST_PROMPT)
    await submitComposer()
    await expectAssistantReply(FIRST_REPLY)
    await browser.waitUntil(() => threadStatus(threadId) === 'idle', { timeout: 30_000 })
    await firstTurn.assertComplete()
    // The profile carries the earlier chats' turns on this thread; what it shows now must
    // come back exactly so, the new prompt once.
    const before = await userMessages()
    const repliesBefore = await replies()
    assert.ok(before.some((text) => text.startsWith(FIRST_PROMPT)))

    const mainPid = await browser.execute(
      async () =>
        (await window.api.processManager.snapshot()).processes.find((entry) => entry.type === 'App')
          ?.pid ?? null,
    )
    assert.ok(mainPid !== null && mainPid > 1)
    await pressCloseButton(fixtureDir)
    await browser.waitUntil(() => !alive(mainPid), {
      timeout: 90_000,
      interval: 200,
      timeoutMsg: 'Copse did not quit when its window closed',
    })
    await browser.waitUntil(() => reachable() !== null, {
      timeout: 60_000,
      interval: 500,
      timeoutMsg: 'the host started at the quit did not serve the browser',
    })
    const sessionId = reachable()
    assert.ok(sessionId !== null)
    const state = (): string => `host log tail:\n${hostLog().split('\n').slice(-25).join('\n')}`

    // The page itself, then the existing chat through the shared chat's own reads.
    const page = phoneText('/remote/index.html')
    assert.match(page, /<html/i, 'the host serves /remote/')
    // And the script the page pins, which a browser would load next.
    const script = /<script[^>]*\ssrc="([^"]+)"/i.exec(page)?.[1]
    assert.ok(script, 'the page pins a script')
    const scriptPath = new URL(script, 'https://host.invalid/remote/index.html').pathname
    assert.ok(phoneText(scriptPath).length > 0, `the host serves ${scriptPath}`)
    await browser.waitUntil(() => sharedThread(threadId).includes(FIRST_REPLY), {
      timeout: 30_000,
      interval: 500,
      timeoutMsg: `the shared chat did not show the existing chat (${state()})`,
    })
    const read = phone('/api/remote/read', {
      version: 1,
      channel: 'threads:load-messages',
      args: [PROJECT_ID, threadId],
    })
    assert.ok(JSON.stringify(read['value']).includes(FIRST_PROMPT), 'the read loads the chat')

    // A new chat from the browser runs in the host, and asks the browser to approve.
    const sent = phone(
      '/api/action',
      action(sessionId, { action: 'message', threadId: null, text: NEW_CHAT_PROMPT }),
    )
    assert.equal(sent.ok, true, sent.error ?? 'the new chat was refused')
    const newThreadId = sent['threadId']
    assert.ok(typeof newThreadId === 'string' && newThreadId !== threadId, 'a new chat was made')
    let approvalId = ''
    await browser.waitUntil(
      () => {
        const decision = phone(`/api/thread/${PROJECT_ID}/${newThreadId}`).decisions?.find(
          (entry) => entry.kind === 'approval',
        )
        approvalId = decision?.id ?? ''
        return approvalId !== ''
      },
      { timeout: 60_000, interval: 500, timeoutMsg: `the browser saw no approval (${state()})` },
    )
    assert.equal(
      phone(
        '/api/action',
        action(sessionId, {
          action: 'approval',
          threadId: newThreadId,
          decisionId: approvalId,
          approved: true,
        }),
      ).ok,
      true,
    )
    await browser.waitUntil(
      () =>
        threadStatus(newThreadId) === 'idle' && sharedThread(newThreadId).includes(NEW_CHAT_REPLY),
      {
        timeout: 60_000,
        interval: 500,
        timeoutMsg: `the new chat's answer did not reach the shared chat (${state()})`,
      },
    )

    // Still closed, the host keeps the app's checks: a message carrying a review of a
    // plan the thread no longer has is refused in the app's words (the same
    // admitReviewedMobilePlan the app runs; mobile-controls.e2e.ts covers a revision
    // that moved on with the app open),
    // a read-only device cannot act or read a transcript, and a revoked one gets nothing.
    const stale = requestWith(
      token,
      '/api/action',
      action(sessionId, {
        action: 'message',
        threadId,
        text: 'Sent against an old plan.',
        planReview: {
          planId: 'gone',
          revision: 1,
          contentHash: 'a'.repeat(64),
          authorityHash: 'b'.repeat(64),
        },
      }),
    )
    assert.equal(stale.status, 409, stale.body)
    assert.match(
      stale.body,
      /The thread plan changed\. Refresh it on your phone and review it before sending\./,
    )
    const transcript = {
      version: 1,
      channel: 'threads:load-messages',
      args: [PROJECT_ID, threadId],
    }
    const blocked = action(sessionId, { action: 'message', threadId, text: 'Read-only send.' })
    assert.equal(statusWith(readOnlyToken, '/api/activity'), 200)
    assert.equal(statusWith(readOnlyToken, '/api/action', blocked), 403)
    assert.equal(statusWith(readOnlyToken, '/api/remote/read', transcript), 403)
    assert.equal(statusWith(revokedToken, '/api/activity'), 401)
    assert.equal(statusWith(revokedToken, '/api/remote/read', transcript), 401)
    assert.equal(statusWith(revokedToken, '/api/action', blocked), 401)
    await browser.waitUntil(() => threadStatus(threadId) === 'idle', { timeout: 10_000 })

    // The relaunched app shows both chats, each message once.
    await browser.reloadSession()
    await $(`.chat-row[data-thread-id="${newThreadId}"]`).waitForExist({ timeout: 60_000 })
    await $(`.chat-row[data-thread-id="${newThreadId}"]`).click()
    await expectAssistantReply(NEW_CHAT_REPLY)
    const fresh = await userMessages()
    assert.equal(fresh.length, 1, `user messages shown: ${JSON.stringify(fresh)}`)
    assert.ok(
      fresh[0]?.startsWith(NEW_CHAT_PROMPT),
      `user messages shown: ${JSON.stringify(fresh)}`,
    )
    const freshReplies = await replies()
    assert.equal(
      freshReplies.filter((text) => text.includes(NEW_CHAT_REPLY)).length,
      1,
      `replies shown: ${JSON.stringify(freshReplies)}`,
    )
    await $(`.chat-row[data-thread-id="${threadId}"]`).click()
    await expectAssistantReply(FIRST_REPLY)
    assert.deepEqual(await userMessages(), before)
    assert.deepEqual(await replies(), repliesBefore)
  })
})
