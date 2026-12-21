import { isRecord } from '@copse/std/unknown-value.ts'
import { createServer, type Server } from 'node:http'
import { chmodSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { $, browser, expect } from '@wdio/globals'
import { writeE2eEnv } from './helpers/e2e-env.ts'
import { readSeededSettings, resetUserData, seedOnboardingFixture } from './helpers/seed-config.ts'
import { saveAppScreenshot } from './helpers/screenshot.ts'
import { removeE2eTree } from './helpers/remove-tree.ts'

// The happy path with real detections, made deterministic by injecting them:
// two provider keys through the electron-shell env file (bootstrap.cjs applies
// it before main runs), a fixture "Jan" server on its preset port 1337, and a
// fixture LM Studio server whose stable port is seeded as localServerUrl.
// The spec then proves the checklist honours unticking and that finish
// persists imports + relative-selector defaults to settings.json on disk.

function modelServer(modelId: string): Server {
  return createServer((req, res) => {
    if (req.url?.startsWith('/v1/models')) {
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify({ data: [{ id: modelId }] }))
      return
    }
    res.statusCode = 404
    res.end()
  })
}

function listen(server: Server, port: number, what: string): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once('error', (err: NodeJS.ErrnoException) => {
      reject(
        err.code === 'EADDRINUSE'
          ? new Error(
              `port ${String(port)} is busy — is ${what} actually running on this machine? ` +
                'Stop it (or skip this spec) and retry.',
            )
          : err,
      )
    })
    server.listen(port, '127.0.0.1', () => {
      const address = server.address()
      if (!address || typeof address === 'string') {
        reject(new Error('Expected a bound TCP server address'))
        return
      }
      resolve(address.port)
    })
  })
}

describe('onboarding: scan finds keys and local servers', () => {
  const janServer = modelServer('e2e-jan-model')
  const lmServer = modelServer('e2e-lm-model')
  const originalPath = process.env['PATH']
  let agentBinDir = ''

  before(async function () {
    this.timeout(120_000)
    // Jan's preset probe URL is fixed (http://127.0.0.1:1337/v1), so the fixture
    // must own the real port. Keep LM Studio's displayed URL stable too;
    // fail clearly if a real server already owns its standard port.
    await listen(janServer, 1337, 'Jan (or something else on its port)')
    const lmPort = await listen(lmServer, 1234, 'LM Studio (or something else on its port)')
    // Exercise normal PATH-based ACP discovery against a controlled fixture so
    // the checklist and its screenshot don't depend on the runner's installs.
    agentBinDir = mkdtempSync(join(tmpdir(), 'copse-onboarding-agent-'))
    const cursorAgent = join(agentBinDir, 'cursor-agent')
    writeFileSync(cursorAgent, '#!/bin/sh\nexit 0\n', 'utf8')
    chmodSync(cursorAgent, 0o755)
    writeE2eEnv({
      ANTHROPIC_API_KEY: 'sk-ant-e2e-scan-import-0001',
      OPENAI_API_KEY: 'sk-oai-e2e-scan-import-0001',
      PATH: [agentBinDir, '/usr/bin', '/bin'].join(delimiter),
    })
    seedOnboardingFixture({ localServerUrl: `http://127.0.0.1:${String(lmPort)}/v1` })
    await browser.reloadSession()
  })

  after(async () => {
    // Restore the blanked-key base env for later specs in this worker.
    writeE2eEnv({ PATH: originalPath })
    await new Promise((resolve) => janServer.close(resolve))
    await new Promise((resolve) => lmServer.close(resolve))
    removeE2eTree(agentBinDir)
    resetUserData()
  })

  it('pre-checks every detection and shows LM Studio as automatic', async function () {
    this.timeout(120_000)
    const overlay = await $('#onboarding-dialog').getElement()
    await overlay.waitForDisplayed({ timeout: 30_000 })

    // Automatic onboarding may inspect local services, but shell startup files
    // stay untouched until this explicit choice records consent.
    expect(readSeededSettings()['envKeyAutoDetectEnabled']).toBeUndefined()
    await overlay.$('#onboarding-scan-env').click()
    await browser.waitUntil(async () => readSeededSettings()['envKeyAutoDetectEnabled'] === true, {
      timeout: 15_000,
      timeoutMsg: 'environment scan consent was not persisted',
    })

    const row = (kind: string, id: string): string =>
      `.detected-item-row[data-kind="${kind}"][data-id="${id}"]`
    await overlay.$(row('env-key', 'anthropic')).waitForDisplayed({ timeout: 30_000 })

    for (const id of ['anthropic', 'openai']) {
      const box = overlay.$(`${row('env-key', id)} input.detected-item-check`)
      await box.waitForExist({ timeout: 10_000 })
      expect(await box.isSelected()).toBe(true)
    }
    const janBox = overlay.$(`${row('local-server', 'jan')} input.detected-item-check`)
    await janBox.waitForExist({ timeout: 10_000 })
    expect(await janBox.isSelected()).toBe(true)

    // LM Studio needs no import — its row is informational.
    const lmRow = overlay.$(row('local-server', 'lmstudio'))
    await lmRow.waitForExist({ timeout: 10_000 })
    expect(await lmRow.getText()).toContain('used automatically')
    expect(await lmRow.$$('input').length).toBe(0)

    const cursorRow = overlay.$(row('acp-agent', 'cursor'))
    await cursorRow.waitForExist({ timeout: 10_000 })
    expect(await cursorRow.getText()).toContain('cursor-agent')
    expect(await cursorRow.getText()).not.toContain(agentBinDir)

    // The whole checklist reads as "coding agents", never as a protocol name.
    // (The row's `data-kind="acp-agent"` is an identifier, not copy.)
    expect(await overlay.getText()).not.toMatch(/\b(?:ACP|JSON-RPC|stdio|harness)\b/)

    await saveAppScreenshot('onboarding-scan-results.png')
  })

  it('finish imports what stayed ticked and writes relative-selector defaults', async function () {
    this.timeout(120_000)
    const overlay = await $('#onboarding-dialog').getElement()

    // Untick OpenAI: its key must stay out of Copse storage.
    await overlay
      .$('.detected-item-row[data-kind="env-key"][data-id="openai"] input.detected-item-check')
      .click()
    await overlay.$('#onboarding-finish').click()
    await browser.waitUntil(
      async () =>
        browser.execute(
          () =>
            document.querySelector<HTMLDialogElement>('#onboarding-dialog')?.open === false ||
            document.querySelector<HTMLElement>('#onboarding-save-error')?.hidden === false,
        ),
      { timeout: 30_000, timeoutMsg: 'onboarding did not close after finish' },
    )

    if (await $('#onboarding-save-error').isDisplayed()) {
      // A runner without secure storage keeps the refused key visible. The
      // successfully imported server still supplies the local defaults.
      await expect($('#onboarding-save-error')).toHaveText(expect.stringContaining('anthropic'))
      await expect($('#onboarding-skip')).toHaveText('Continue with saved connections')
      await $('#onboarding-skip').click()
      await $('#onboarding-dialog').waitForDisplayed({ reverse: true })
    }
    const settings = readSeededSettings()
    expect(settings['onboardingCompleted']).toBe(true)
    expect(settings['envKeyAutoDetectEnabled']).toBe(true)

    const keyValue = settings['apiKey']
    const apiKeys = isRecord(keyValue) ? keyValue : {}
    // The unticked key must never land, on any platform.
    expect(apiKeys['openai'] ?? settings['apiKey.openai']).toBeUndefined()
    // The ticked key lands wherever an OS keyring exists. On keyring-less
    // runners (Linux docker) the bulk import deliberately refuses plaintext —
    // prove that refusal, not a broken pipeline, is why the key is absent:
    // consent is on and the detection still resolves, so a re-run reports the
    // key as refused (or already-configured where the first import stored it).
    const anthropicKey = apiKeys['anthropic'] ?? settings['apiKey.anthropic']
    const rerun = await browser.execute(() => window.api.settings.importEnvKeys(['anthropic']))
    expect(rerun.imported).toEqual([])
    expect(rerun.skipped).toEqual([
      {
        provider: 'anthropic',
        reason: anthropicKey !== undefined ? 'already-configured' : 'plaintext-storage-refused',
      },
    ])

    // The Jan fixture's model was imported into the extra-provider store.
    expect(JSON.stringify(settings['extraProviders'] ?? '')).toContain('e2e-jan-model')

    // Defaults are relative selectors — never fixed model ids.
    expect(settings['model']).toBe('auto:balanced')
    expect(settings['localDefaultModel']).toBe('auto:best-local')
    expect(settings['smallTasksModel']).toBe('auto:best-local')
    expect(settings['subagentModel']).toBe('auto:best-local')
    expect(settings['localSubagentsEnabled']).toBe(true)
    expect(settings['localTodoItemsEnabled']).toBe(true)
  })
})
