import { hydrateScreenshots } from './scripts/lib/screenshot-hydration.mts'
import { z } from 'zod'
import { safeJsonParse, decodeWithSchema } from './packages/std/src/safe-json.ts'
import type { Server } from 'node:http'
import { createServer } from 'node:http'
import { createReadStream, existsSync, mkdirSync, statSync } from 'node:fs'
import { extname, join, resolve, sep } from 'node:path'
import { browser } from '@wdio/globals'
import { installDeleteSessionSafety, withTimeout } from './tests/e2e/helpers/after-test-safety.ts'
import { prepareBenchmarkExplorerFixture } from './tests/demo/helpers/benchmark-explorer-fixture.ts'
import { buildMobileAssets } from './scripts/mobile-build.mts'
import { MOBILE_CONTENT_SECURITY_POLICY } from './src/shared/mobile-content-security-policy.ts'
import { mobileAssetRoutes } from './src/shared/mobile-asset-routes.ts'
import { loadRemoteAssets } from './src/main/services/mobile/remote-assets.ts'
import { CHATGPT_CALLBACK_PAGE } from './src/main/services/providers/chatgpt-plan-oauth.ts'
import { createRemoteChatFixture } from './tests/demo/helpers/remote-chat-fixture.ts'
import { installPageViewport } from './tests/demo/helpers/page-viewport.ts'
import { DEMO_CHROME_PIN } from './scripts/lib/demo-chrome.mts'
import { demoServerOrigin, listenDemoServer } from './scripts/lib/demo-server.mts'

/** Cap how long afterTest may talk to a possibly-dead Chrome session. */
const AFTER_TEST_SESSION_BUDGET_MS = 5_000

const DEMO_ROOT = resolve('dist/demo')
const PROTOTYPE_ROOT = resolve('prototypes')
const PROTOTYPE_MOUNT = '/prototypes'
const MOBILE_ROOT = resolve('dist/mobile')
const MOBILE_MOUNT = '/mobile'
// Static workshops reuse the shipped theme tokens and local fonts.
const PROTOTYPE_ASSETS = [
  { mount: '/src/renderer/styles', root: resolve('src/renderer/styles') },
  { mount: '/assets/fonts', root: resolve('assets/fonts') },
]
const MARKETING_ROOT = resolve('site')
const MARKETING_MOUNT = '/marketing'
const MARKETING_DEMO_MOUNT = `${MARKETING_MOUNT}/demo/main`
let server: Server | undefined

/**
 * The pinned Chrome for Testing build, its sha256 values and the bump steps
 * live in `scripts/lib/demo-chrome.mts`: a bump changes the version and both
 * hashes together. CI installs it with `scripts/install-demo-chrome.mts` and
 * passes the verified binaries in through COPSE_DEMO_CHROME_BINARY /
 * COPSE_DEMO_CHROMEDRIVER_BINARY, so WebdriverIO's own unverified download is
 * never used there.
 */
const DEMO_CHROME_VERSION = DEMO_CHROME_PIN.version
if (process.env['CI'] && !process.env['COPSE_DEMO_CHROME_BINARY']) {
  throw new Error(
    'CI must run the browser tier on the checksum-verified Chrome: run ' +
      '`node scripts/install-demo-chrome.mts` before `test:demo`.',
  )
}

const contentTypes: Readonly<Record<string, string>> = {
  '.css': 'text/css; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.ttf': 'font/ttf',
}

async function startDemoServer(): Promise<void> {
  await hydrateScreenshots()
  let mobileStep = 0
  let mobileText = ''
  let mobileImage = ''
  const mobileSession = '11111111-1111-4111-8111-111111111111'
  const approvalId = '22222222-2222-4222-8222-222222222222'
  const questionId = '33333333-3333-4333-8333-333333333333'
  const runId = '44444444-4444-4444-8444-444444444444'

  await prepareBenchmarkExplorerFixture()
  await buildMobileAssets(MOBILE_ROOT)
  const remoteAssets = await loadRemoteAssets(join(MOBILE_ROOT, 'remote'))
  const remoteFixture = createRemoteChatFixture()
  server = createServer((request, response) => {
    const requestUrl = new URL(request.url ?? '/', 'http://127.0.0.1')
    const pathname = decodeURIComponent(requestUrl.pathname)
    const remoteAsset = remoteAssets.get(pathname)
    if (remoteAsset) {
      response.writeHead(200, remoteAsset.headers).end(remoteAsset.body)
      return
    }
    if (remoteFixture(pathname, request, response)) return
    if (pathname === '/fixtures/chatgpt-callback') {
      // Render the shipped fallback over loopback. A top-level data URL can
      // be blocked by the browser, and the real page tries to close its tab.
      const page = CHATGPT_CALLBACK_PAGE.replace(/<script>[\s\S]*?<\/script>/, '')
      response
        .writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' })
        .end(page)
      return
    }
    if (pathname === '/mobile-fixture/reset') {
      mobileStep = 0
      mobileText = ''
      mobileImage = ''
      response.writeHead(200).end('{}')
      return
    }
    if (pathname === '/api/action' && request.method === 'POST') {
      const chunks: Buffer[] = []
      request.on('data', (chunk: Buffer) => chunks.push(chunk))
      request.on('end', () => {
        const body = safeJsonParse(
          Buffer.concat(chunks).toString(),
          decodeWithSchema(
            z.object({
              action: z.enum(['approval', 'answer', 'stop', 'message']),
              text: z.string().optional(),
              image: z.string().optional(),
            }),
          ),
        )
        if (!body || request.headers.authorization !== 'Bearer visual-test-token') {
          response.writeHead(400).end('{}')
          return
        }
        if (body.action === 'approval') mobileStep = 1
        if (body.action === 'answer') mobileStep = 2
        if (body.action === 'stop') mobileStep = 3
        if (body.action === 'message') {
          mobileText = body.text ?? ''
          mobileImage = body.image ?? ''
        }
        response
          .writeHead(200, { 'Content-Type': 'application/json' })
          .end(JSON.stringify({ ok: true, threadId: 'thread-1', queued: mobileStep < 3 }))
      })
      return
    }
    if (/^\/api\/thread\/proj-1\/thread-1\/image\/(?:mobile-user|assistant-1)\/0$/.test(pathname)) {
      if (request.headers.authorization !== 'Bearer visual-test-token' || !mobileImage) {
        response.writeHead(404).end('{}')
        return
      }
      response
        .writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' })
        .end(JSON.stringify({ image: mobileImage }))
      return
    }
    if (pathname === '/api/activity' || pathname === '/api/thread/proj-1/thread-1') {
      if (request.headers.authorization !== 'Bearer visual-test-token') {
        response.writeHead(401, { 'Cache-Control': 'no-store' }).end('{}')
        return
      }
      const body =
        pathname === '/api/activity'
          ? {
              sessionId: mobileSession,
              access: 'control',
              projects: [{ id: 'proj-1', name: 'Copse' }],
              refreshedAt: Date.now(),
              rows: [
                {
                  projectId: 'proj-1',
                  projectName: 'Copse',
                  threadId: 'thread-1',
                  title: 'Review the release',
                  group: mobileStep < 2 ? 'needs-you' : 'working',
                  state:
                    mobileStep === 0
                      ? 'needs-approval'
                      : mobileStep === 1
                        ? 'needs-answer'
                        : 'working',
                  detail:
                    mobileStep === 0
                      ? '1 approval waiting'
                      : mobileStep === 1
                        ? '1 answer waiting'
                        : 'Agent running',
                  lastSavedAt: Date.now() - 120_000,
                },
                {
                  projectId: 'proj-1',
                  projectName: 'Copse',
                  threadId: 'thread-2',
                  title: 'Run the focused tests',
                  group: 'working',
                  state: 'working',
                  detail: 'Agent running · last saved activity shown below',
                  lastSavedAt: Date.now() - 15_000,
                },
                {
                  projectId: 'proj-1',
                  projectName: 'Copse',
                  threadId: 'thread-3',
                  title: 'Document the migration',
                  group: 'recent',
                  state: 'finished',
                  detail: 'Latest completed output',
                  lastSavedAt: Date.now() - 480_000,
                },
                {
                  projectId: 'proj-1',
                  projectName: 'Copse',
                  threadId: 'thread-4',
                  title: 'Polish the onboarding copy',
                  group: 'has-changes',
                  state: 'finished',
                  detail: 'Latest completed output',
                  lastSavedAt: Date.now() - 300_000,
                },
              ],
            }
          : {
              projectName: 'Copse',
              title: 'Review the release',
              sessionId: mobileSession,
              access: 'control',
              runId: mobileStep < 3 ? runId : null,
              attention: [],
              decisions:
                mobileStep === 0
                  ? [
                      {
                        id: approvalId,
                        kind: 'approval',
                        title: 'Run outside sandbox?',
                        body: 'pnpm run check',
                        advice: 'This command needs access outside the project sandbox.',
                      },
                    ]
                  : mobileStep === 1
                    ? [
                        {
                          id: questionId,
                          kind: 'question',
                          questions: [
                            {
                              question: 'Which tests should I run?',
                              options: ['Focused tests', 'Full suite'],
                            },
                          ],
                        },
                      ]
                    : [],
              messages: [
                {
                  id: 'initial-user',
                  role: 'user',
                  content: 'Check the release notes.',
                  summary: null,
                  imageCount: 0,
                },
                {
                  id: 'tool-summary',
                  role: 'assistant',
                  content: '',
                  summary: 'Read RELEASE_NOTES.md',
                  imageCount: 0,
                },
                ...(mobileText || mobileImage
                  ? [
                      {
                        id: 'mobile-user',
                        role: 'user',
                        content: mobileText,
                        summary: null,
                        imageCount: mobileImage ? 1 : 0,
                      },
                    ]
                  : []),
                {
                  id: 'assistant-1',
                  role: 'assistant',
                  content: 'The release notes are ready. </p><img src=x onerror=alert(1)>',
                  summary: 'Reviewed three files',
                  imageCount: mobileImage ? 1 : 0,
                },
              ],
            }
      response
        .writeHead(200, {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'no-store',
        })
        .end(JSON.stringify(body))
      return
    }
    const marketingDemoPath = mountedPath(pathname, MARKETING_DEMO_MOUNT)
    const marketingPath = mountedPath(pathname, MARKETING_MOUNT)
    const prototypePath = mountedPath(pathname, PROTOTYPE_MOUNT)
    const mobilePath = mountedPath(pathname, MOBILE_MOUNT)
    const sharedAsset = PROTOTYPE_ASSETS.map(({ mount, root }) => ({
      root,
      path: mountedPath(pathname, mount),
    })).find((asset) => asset.path !== null)
    const root = sharedAsset
      ? sharedAsset.root
      : mobilePath
        ? MOBILE_ROOT
        : prototypePath
          ? PROTOTYPE_ROOT
          : marketingDemoPath
            ? DEMO_ROOT
            : marketingPath
              ? MARKETING_ROOT
              : DEMO_ROOT
    const relativePath =
      sharedAsset?.path ??
      mobilePath ??
      prototypePath ??
      marketingDemoPath ??
      marketingPath ??
      normalizedPath(pathname)
    const path = resolve(root, `.${relativePath}`)
    if (path !== root && !path.startsWith(`${root}${sep}`)) {
      response.writeHead(403).end('Forbidden')
      return
    }
    if (!existsSync(path) || !statSync(path).isFile()) {
      response.writeHead(404).end('Not found')
      return
    }
    // Mobile routes carry the LAN server's own headers, so the page and its
    // Mermaid frame document get the same policies as on a phone.
    const mobileRoute =
      mobilePath === null
        ? undefined
        : mobileAssetRoutes().get(mobilePath === '/index.html' ? '/' : mobilePath)
    response.writeHead(200, {
      'Content-Type': contentTypes[extname(path)] ?? 'application/octet-stream',
      'Cache-Control': 'no-store',
      ...(mobilePath ? { 'Content-Security-Policy': MOBILE_CONTENT_SECURITY_POLICY } : {}),
      ...mobileRoute?.headers,
    })
    createReadStream(path).pipe(response)
  })
  await listenDemoServer(server)
}

function normalizedPath(pathname: string): string {
  return pathname === '/' || pathname === '' ? '/index.html' : pathname
}

function mountedPath(pathname: string, mount: string): string | null {
  if (pathname !== mount && !pathname.startsWith(`${mount}/`)) return null
  return normalizedPath(pathname.slice(mount.length))
}

function stopDemoServer(): Promise<void> {
  return new Promise((resolveStopped) => {
    if (!server) {
      resolveStopped()
      return
    }
    server.close(() => {
      resolveStopped()
    })
  })
}

export const config: WebdriverIO.Config = {
  // Preserve v9's first-match `$` behavior for the existing fixture selectors.
  strictSelectors: false,
  runner: 'local',
  // The check fleet runs several PR build jobs concurrently. WebdriverIO's
  // default shared /tmp cache lets one interrupted download leave another job
  // with a partial Chrome/ChromeDriver archive, so keep this job's downloads
  // inside its isolated checkout.
  cacheDir: resolve('.cache/wdio-demo'),
  specs: ['./tests/demo/**/*.demo.ts'],
  // Browser-hosted scenarios are materially lighter than Electron sessions.
  // Four workers keep a growing geometry tier to two startup waves on the
  // standard check runner without approaching the e2e shard's process load.
  maxInstances: 4,
  // A Chrome session can occasionally wedge while loading a demo scenario, before the
  // spec body runs. Retry the whole spec once so WebdriverIO starts a fresh worker;
  // deterministic failures still fail on the second attempt.
  specFileRetries: 1,
  logLevel: 'warn',
  bail: 0,
  waitforTimeout: 15_000,
  connectionRetryTimeout: 120_000,
  connectionRetryCount: 1,
  capabilities: [
    {
      browserName: 'chrome',
      // A local Chromium override brings its own version.
      ...(process.env['COPSE_DEMO_CHROME_BINARY'] ? {} : { browserVersion: DEMO_CHROME_VERSION }),
      'wdio:enforceWebDriverClassic': true,
      'goog:chromeOptions': {
        args: [
          '--headless=new',
          '--window-size=1280,800',
          '--disable-gpu',
          '--no-sandbox',
          '--disable-dev-shm-usage',
          ...(process.env['COPSE_DEMO_USER_DATA_DIR']
            ? [`--user-data-dir=${process.env['COPSE_DEMO_USER_DATA_DIR']}`]
            : []),
        ],
        // A sandbox without access to the Chrome-for-Testing downloads can
        // point at a Chromium and a matching chromedriver it already has.
        ...(process.env['COPSE_DEMO_CHROME_BINARY']
          ? { binary: process.env['COPSE_DEMO_CHROME_BINARY'] }
          : {}),
      },
      ...(process.env['COPSE_DEMO_CHROMEDRIVER_BINARY']
        ? { 'wdio:chromedriverOptions': { binary: process.env['COPSE_DEMO_CHROMEDRIVER_BINARY'] } }
        : {}),
    },
  ],
  framework: 'mocha',
  reporters: ['spec'],
  // Match wdio.ci.conf.ts headroom: under CI load the build job runs four
  // headless Chromes while `check` is still bundling/testing on the same
  // ~6 GB runner. A mid-suite remount that is fine locally (~1s) can stall
  // past 30s (develop tip 3f7a2961 / chat-layout-styling.demo.ts).
  mochaOpts: { ui: 'bdd', timeout: 90_000 },
  onPrepare: startDemoServer,
  // Workers reload this file in separate processes. Forward the URL of this
  // launcher's live server, never a fixed port that another build may own.
  onWorkerStart(_cid, _caps, _specs, args) {
    args.baseUrl = demoServerOrigin(server)
  },
  onComplete: stopDemoServer,
  async before() {
    // Demo Chrome can wedge on session DELETE the same way Electron e2e does
    // (#1134 tip b21d7f73 / markdown-list-indent.demo.ts). Cap + swallow so
    // teardown cannot flip a green demo suite red.
    installDeleteSessionSafety(browser)
    // Chrome for Testing's headless window is taller than its page, so window
    // sizes are page sizes in this tier, starting at 1280x800.
    await installPageViewport(browser)
  },
  afterTest: async (_test, _context, result) => {
    if (!result.passed) {
      try {
        const failureDir = join(process.cwd(), 'e2e-failure-artifacts')
        mkdirSync(failureDir, { recursive: true })
        await withTimeout(
          browser.saveScreenshot(join(failureDir, 'demo-failure.png')),
          AFTER_TEST_SESSION_BUDGET_MS,
          'demo afterTest failure screenshot',
        )
      } catch {
        // session/runner likely already dead — nothing to capture
      }
    }
  },
}
