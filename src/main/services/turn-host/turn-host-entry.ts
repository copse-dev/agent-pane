/**
 * The process entry of the resident turn host (`docs/plans/local-turn-worker.md`,
 * "Every turn in a turn host"). Bundled by `scripts/main-bundles.mts` into
 * `dist/main/turn-host.js` and run by the app with its own binary under
 * `ELECTRON_RUN_AS_NODE=1`, detached, so it outlives the app. Nothing here may
 * import `electron`.
 *
 *   turn-host.js --user-data <dir> [--app-version <v>] [--packaged] [--ready-file <path>]
 *                [--relay-inference] [--commands-unsandboxed]
 *
 * With `--relay-inference` (a worker on an SSH host) every model call is made
 * by the attached app with its own keys (`host-inference-relay.ts`), and with
 * `--commands-unsandboxed` its commands are judged as an SSH project's are.
 *
 * With `--ready-file`, it writes the socket path it serves (or that another
 * host already serves) there once a client can connect: a starter on another
 * machine reads it rather than working the path out for itself.
 *
 * It boots the profile read-only, as the per-turn worker does (decision 4),
 * boots the agent runtime once, and serves the profile's turn-host line until
 * it has had no turn and no app attached for ten minutes.
 *
 * Exit codes: 0 it went idle or retired; 2 another host already serves the
 * profile; 1 it could not start.
 */
import type { LLMProvider } from '@copse/llm/wire-types.ts'
import { randomUUID } from 'node:crypto'
import { writeFileSync } from 'node:fs'
import { setTimeout as delay } from 'node:timers/promises'
import { hostname } from 'node:os'
import { join } from 'node:path'
import { parseArgs } from 'node:util'
import type { ProfileStoreChange } from '../turn-worker/read-only-profile-store.ts'
import { installReadOnlyProfile } from '../turn-worker/worker-profile.ts'
import { quietWorkerEnvironment } from '../turn-worker/worker-environment.ts'
import { connectTurnHost, turnHostSocketPath } from './turn-host-protocol.ts'
import type { TurnHost, TurnHostDependencies } from './turn-host.ts'
import type { HostPhoneDecisions } from './host-approvals.ts'
import type { MobilePlanReview } from '../../../shared/mobile-chat.ts'
import {
  copseAppOpen,
  HostSchedules,
  SCHEDULES_RUN_WHILE_CLOSED_SETTING,
  schedulesRunAfterQuit,
} from './host-schedules.ts'
import {
  HostMobile,
  MOBILE_CONNECTED_WHILE_CLOSED_SETTING,
  mobileServedAfterQuit,
} from './host-mobile.ts'
import { HostPhoneMessages, NewThreadRefused, type ThreadRefusal } from './host-phone-messages.ts'
import { fallbackThreadTitle } from '../../../shared/thread-title.ts'
import { HostInferenceRelay } from './host-inference-relay.ts'
import { keptStoreWritesPath, PendingStoreWrites } from './pending-store-writes.ts'
import { claimHostLock, hostLockPath, type HostLock } from './host-lock.ts'
import { closeInheritedSockets } from './inherited-sockets.ts'

function log(line: string): void {
  process.stderr.write(`[turn-host ${new Date().toISOString()}] ${line}\n`)
}

async function main(): Promise<number> {
  // Before anything here opens a socket of its own.
  closeInheritedSockets()
  quietWorkerEnvironment(process.env)
  const { values } = parseArgs({
    options: {
      'user-data': { type: 'string' },
      'app-version': { type: 'string' },
      packaged: { type: 'boolean', default: false },
      'ready-file': { type: 'string' },
      // On another machine: model calls go to the attached app, which holds the keys.
      'relay-inference': { type: 'boolean', default: false },
      'commands-unsandboxed': { type: 'boolean', default: false },
    },
    strict: true,
  })
  const userDataPath = values['user-data']
  if (!userDataPath) {
    log('usage: turn-host --user-data <dir>')
    return 1
  }
  const version = values['app-version'] ?? 'turn-host'
  const socketPath = turnHostSocketPath(userDataPath)

  // One host per profile. Serving would take the path over from a live one.
  const existing = await connectTurnHost(
    socketPath,
    () => undefined,
    () => undefined,
  )
  const readyFile = values['ready-file']
  const ready = (): void => {
    if (readyFile !== undefined) writeFileSync(readyFile, `${socketPath}\n`, { mode: 0o600 })
  }
  if (existing) {
    existing.close()
    ready()
    log('another host already serves this profile')
    return 2
  }
  // A host still booting does not answer yet: the lock covers it.
  const lock = await claimHostLock(hostLockPath(userDataPath))
  if (lock === null) {
    ready()
    log('another host is starting for this profile')
    return 2
  }
  try {
    return await serveProfile(values, userDataPath, version, socketPath, ready, lock)
  } finally {
    await lock.release()
  }
}

/** The flags the rest of the boot reads. */
interface HostArgs {
  packaged: boolean
  'relay-inference': boolean
  'commands-unsandboxed': boolean
}

async function serveProfile(
  values: HostArgs,
  userDataPath: string,
  version: string,
  socketPath: string,
  ready: () => void,
  lock: HostLock,
): Promise<number> {
  // The profile has to be in place before any module that opens a store loads,
  // so everything past this point is imported dynamically.
  // A turn's writes to shared stores go to the app once the host is up (decision 5).
  // With no app attached, a write waits on disk for the next one (R6 step 1).
  const pending = await PendingStoreWrites.load(keptStoreWritesPath(userDataPath), log)
  let forward: (store: string, changes: ProfileStoreChange[]) => void = (store, changes) => {
    pending.add(store, changes)
  }
  const profile = await installReadOnlyProfile({
    userDataPath,
    version,
    packaged: values.packaged,
    log,
    onChange: (store, changes) => {
      forward(store, changes)
    },
    overlay: (stores) => pending.overlay(stores),
  })
  const [{ bootWorkerRuntime }, { TurnHost }, { serveTurnHost }, { initSshAskpassServer }] =
    await Promise.all([
      import('../turn-worker/worker-runtime.ts'),
      import('./turn-host.ts'),
      import('./turn-host-protocol.ts'),
      import('../ssh-workspace/askpass.ts'),
    ])
  // The host's own askpass socket, apart from the app's: OpenSSH run by a host
  // turn asks here, and the turn's handler puts the question to the window.
  initSshAskpassServer(join(userDataPath, 'turn-host'))
  const runtime = await bootWorkerRuntime(log)
  // Its turns' background tasks are recorded here, apart from the app's
  // (desktop-shell-client.md, step 2), before anything asks for the supervisor.
  const { useTurnHostTaskStore } = await import('../supervisor/task-supervisor.ts')
  useTurnHostTaskStore()
  const [
    { getWorkspaceRoot, rereadPersistedWorkspaceRoot },
    { initSkillsRegistry },
    { initAgentsRegistry },
    { followCodeModeSettingInHost, registerSkillTools },
    { reloadMcpServers },
    { getPluginService },
    { turnHostCapabilities },
    { anyActiveAcpTurn, cancelAllAgentInitiatedAcpTurns, releaseIdleAcpSession },
    { setAgentInitiatedTurnAuthority },
    { setAcpSessionElsewhere },
    { setAcpToolCompletionHandler },
    { discardCodeCellContainer, stopAllCodeCellContainers },
  ] = await Promise.all([
    import('../workspace.ts'),
    import('../skills/skills-registry.ts'),
    import('../agents/agents-registry.ts'),
    import('../registry-bootstrap.ts'),
    import('../mcp/mcp-registry.ts'),
    import('../plugins/plugin-service.ts'),
    import('./host-can-run.ts'),
    import('../acp/acp-session-pool.ts'),
    import('../acp/agent-initiated-turn.ts'),
    import('../acp/acp-session-owner.ts'),
    import('../acp/tool-completion.ts'),
    import('../code-mode/code-mode-service.ts'),
  ])
  // As the app does when its window selects a project or toggles a plugin
  // (workspace-handlers.ts, plugin-handlers.ts).
  const workspaceChanged = async (): Promise<void> => {
    await initSkillsRegistry()
    await initAgentsRegistry()
    registerSkillTools(runtime.registry)
    await reloadMcpServers(runtime.registry).catch((error: unknown) => {
      log(`could not reload MCP servers for the project: ${String(error)}`)
    })
  }
  runtime.teardownOnSignals()
  // A worker on an SSH host judges its commands as the app judges an SSH
  // project's (docs/shell-permissions.md, "SSH workspaces"): no sandbox, so
  // ordinary commands ask first, whatever the host's own sandbox could do.
  if (values['commands-unsandboxed']) {
    const { setProjectSandboxEnabled } = await import('../../project-sandbox/enabled.ts')
    setProjectSandboxEnabled(false)
  }

  let relay: HostInferenceRelay | undefined
  if (values['relay-inference']) {
    const { setSshHostWorker } = await import('../acp/acp-host-worker.ts')
    setSshHostWorker(hostname())
    const { buildResolvedProvider, resolveTurnParameters, setInferenceRelay } =
      await import('../providers/provider-selection.ts')
    relay = new HostInferenceRelay({
      // A leased model's call is made here, with this host's settings for
      // the call's parameters and the key the user leased it.
      buildLeased: (route, promptCacheKey, opts): LLMProvider =>
        buildResolvedProvider(
          { ...route.description, params: resolveTurnParameters(route.model, opts) },
          route.apiKey,
          promptCacheKey,
        ),
    })
    const made = relay
    setInferenceRelay((model, promptCacheKey, opts) => made.provider(model, promptCacheKey, opts))
  }

  const done = Promise.withResolvers<undefined>()
  // Schedules this host fires while the app is closed (R6 step 2); never on an SSH host.
  let schedules: HostSchedules | null = null
  // Paired phones this host serves while the app is closed (R7 step 1); never on an SSH host.
  let mobile: HostMobile | null = null
  const host = new TurnHost({
    registry: runtime.registry,
    log,
    version,
    // On an SSH host too: the agent runs there as the host's own process,
    // signed in there, found or installed as the app finds it over SSH.
    capabilities: (): ReturnType<typeof turnHostCapabilities> =>
      turnHostCapabilities({ externalAgents: true }),
    ...(relay === undefined
      ? {}
      : {
          inferenceRelay: relay,
          // An SSH host's turns keep their commands in the foreground for now.
          backgroundCommandsRefused:
            'Background commands do not run on an SSH host yet, so this one was stopped. Run it in the foreground instead.',
        }),
    onIdle: (): void => {
      done.resolve(undefined)
    },
    pendingStoreWrites: pending,
    phoneDecisions: await phoneDecisions(),
    reloadProfile: async (): Promise<void> => {
      const before = getWorkspaceRoot()
      await profile.reload()
      // The app follows code mode in its own registry on `settings:set`; this
      // host follows it here, so turning it on needs no restart.
      void followCodeModeSettingInHost(runtime.registry).catch((error: unknown) => {
        log(`could not follow the code-mode setting: ${String(error)}`)
      })
      // The app switched projects: what the turns see comes from the new root.
      const pluginsChanged = await getPluginService().applyPersistedEnablement()
      if (rereadPersistedWorkspaceRoot() !== before || pluginsChanged) await workspaceChanged()
    },
    ...(await testScenarioDependency()),
    releaseAgent: releaseIdleAcpSession,
    agentsBusy: anyActiveAcpTurn,
    holdsUp: (): boolean => schedules?.holdsUp() === true || mobile?.holdsUp() === true,
    pendingWork: (): boolean => phoneMessages?.pending === true,
    handedBack: async (): Promise<void> => {
      await Promise.all([schedules?.settled(), mobile?.handBack()])
    },
    codeCells: { discard: discardCodeCellContainer, stopAll: stopAllCodeCellContainers },
    stopAgentTurns: async (): Promise<void> => {
      cancelAllAgentInitiatedAcpTurns()
      // Each acknowledges its cancel; a quit waits a little for them.
      const deadline = Date.now() + 5_000
      while (anyActiveAcpTurn() && Date.now() < deadline) await delay(100)
    },
  })
  // A turn this host starts itself (a wake, a tool continuation) has the app
  // let the thread's agent go first, as the app has the host.
  setAcpSessionElsewhere((threadId) => host.releaseInApp(threadId))
  // A bridged call that finished after its turn, or was approved late, continues here.
  setAcpToolCompletionHandler((completion, prompt) => host.runToolCompletion(completion, prompt))
  // A turn the agent starts on its own takes its thread through this host's dispatcher.
  setAgentInitiatedTurnAuthority(host.agentInitiatedTurns)
  forward = (store, changes): void => {
    host.storeWrite(store, changes)
  }
  // Background commands: their handles, task records and completion wakes
  // are all here, where the command's turn ran (desktop-shell-client.md,
  // step 2); the app reads and cancels the tasks over the line.
  const [
    { installBackgroundProcessSupervisor },
    { setBackgroundCompletionWakeHandler },
    { setDiffAcceptanceHandler },
  ] = await Promise.all([
    import('../exec/supervised-background-process.ts'),
    import('../exec/background-completion-wake.ts'),
    import('../diff-acceptance-wake.ts'),
  ])
  installBackgroundProcessSupervisor(host.tasks.background)
  // Tasks a host before this one left running: their commands went with it.
  void host.tasks.start().catch((error: unknown) => {
    log(`could not load the background tasks: ${String(error)}`)
  })
  const { setLateCommandPhaseRecorder } = await import('../exec/command-phase.ts')
  setLateCommandPhaseRecorder((owner, toolCallId, phase) =>
    host.updateCommandPhase(owner, toolCallId, phase).catch((error: unknown) => {
      log(`could not record a command stage: ${String(error)}`)
    }),
  )
  setBackgroundCompletionWakeHandler((request) => host.runWake(request))
  // An edit a host turn staged, accepted in the window: its turn goes on here.
  setDiffAcceptanceHandler({
    waitForIdle: (owner) => host.waitForThreadIdle(owner.projectId, owner.threadId),
    wake: (acceptance) => host.runDiffAcceptance(acceptance),
  })
  // Prompts to other threads (a subthread start), which the app's window submits.
  const { setThreadPromptSender } = await import('../thread-prompts.ts')
  setThreadPromptSender(
    (command, signal) => host.threadPrompt(command, signal),
    () => host.threadPromptRefusal(),
  )
  // Nested instruction activations, which the app's Settings → Sources shows.
  const { setNestedActivationSink } = await import('../project-instructions.ts')
  setNestedActivationSink((projectKey, threadId, names) => {
    host.instructionActivation(projectKey, threadId, names)
  })
  // Live command output, which the app paints into its terminal pane.
  const { setShellOutputSink } = await import('../exec/shell-output-context.ts')
  setShellOutputSink((chunk, taskId) => {
    host.shellOutput(chunk, taskId)
  })
  // Serving takes the socket path over: only while this host still holds the lock.
  if (!(await lock.held())) {
    log('another host took this profile while this one started')
    host.dispose()
    await runtime.teardown()
    return 2
  }
  const server = await serveTurnHost(
    socketPath,
    (message, client) => {
      host.handle(message, client)
    },
    (client) => {
      host.left(client)
    },
  )
  host.bindBroadcast(server.broadcast)
  if (relay === undefined) {
    schedules = await startSchedules(host, userDataPath)
    mobile = await startMobile(host, userDataPath)
  }
  ready()
  log(`serving ${socketPath} (version ${version}, pid ${String(process.pid)})`)

  try {
    await done.promise
    log('no turns and no app attached: exiting')
    return 0
  } finally {
    schedules?.stop()
    await mobile?.stop()
    host.dispose()
    await server.close()
    await runtime.teardown()
  }
}

/**
 * Fire the profile's schedules from here while no app is attached and the
 * user asked for it (R6 step 2). Runs are headless, as the app runs one for a
 * project no window shows, and each is a turn this host holds.
 */
async function startSchedules(host: TurnHost, userDataPath: string): Promise<HostSchedules> {
  const [
    { getAutomationService },
    { getSetting },
    { getPluginService },
    { AUTOMATIONS_PLUGIN_ID },
  ] = await Promise.all([
    import('../automations/automation-service.ts'),
    import('../storage/settings.ts'),
    import('../plugins/plugin-service.ts'),
    import('@copse/agent/plugins/automations-plugin.ts'),
  ])
  const automations = getAutomationService()
  const runsHere = (projectId: string, threadId: string): boolean =>
    host.runsThread(projectId, threadId)
  automations.startWithoutWindow(
    (request, sink, claim): Promise<boolean> => host.runScheduledTurn(request, sink, claim),
    runsHere,
    runsHere,
    // A schedule on a model this host can't run (a ChatGPT plan, a remote
    // agent) is left for the app rather than run here anyway.
    (model): string | null => host.cannotRunModel(model),
  )
  const schedules = new HostSchedules({
    tick: (scheduledFor): Promise<void> => automations.tick(scheduledFor),
    // A retiring host starts no run: the newer app it makes way for owns them.
    wanted: (): boolean =>
      !host.isRetiring &&
      schedulesRunAfterQuit({
        setting: getSetting<unknown>(SCHEDULES_RUN_WHILE_CLOSED_SETTING, false),
        pluginEnabled: getPluginService().registry.isEnabled(AUTOMATIONS_PLUGIN_ID),
        hasEnabledSchedules: automations.hasEnabledSchedules(),
      }),
    appOpen: copseAppOpen(userDataPath, (): boolean => host.appAttached),
    // An app open without attaching may have changed the schedules: read them fresh.
    refreshProfile: (): Promise<void> => host.refreshProfile(true),
    log,
  })
  schedules.start()
  return schedules
}

/** The registry the phone's Mobile Companion reads, served from here while no app is open (R7). */
async function phoneDecisions(): Promise<HostPhoneDecisions> {
  const [
    { humanDecisions, humanDecisionActor, humanDecisionSource },
    { trackPendingQuestions },
    { recordDecision },
  ] = await Promise.all([
    import('../human-decisions.ts'),
    import('../ask-user.ts'),
    import('../security/decision-log-store.ts'),
  ])
  return {
    decisions: humanDecisions,
    trackQuestions: trackPendingQuestions,
    // As the app's prompt logs a phone's answers (ask-user.ts).
    questionsAnswered: (projectId, threadId, device): void => {
      recordDecision({
        projectId,
        threadId,
        kind: 'ask-user',
        actor: humanDecisionActor(device),
        verdict: 'approved',
        subject: 'Answered agent questions',
        source: humanDecisionSource(device),
      })
    },
  }
}

/** Messages paired phones sent while the app is closed (R7 step 3), once Mobile Companion starts. */
let phoneMessages: HostPhoneMessages | null = null

/**
 * Serve the paired phones from here while no app is open and the user asked
 * for it (R7 step 1). The app's own listener takes over when it attaches.
 */
async function startMobile(host: TurnHost, userDataPath: string): Promise<HostMobile> {
  const [
    { getSetting },
    { mobileCompanionEnabled, startHostMobileServer },
    { defaultHostRemoteChatDependencies },
    { admitReviewedMobilePlan, setMobileChatSubmitter },
    {
      createThreadWithResult,
      deleteProjectThread,
      getLatestThreadPlan,
      getProjectThread,
      getThreadMeta,
      threadDirectoryPath,
      updateMetaOrThrow,
    },
    { createHeadlessAutomationRun },
    { loadThreadSelection },
    { currentWriterLeaseOwner, readWriterLease },
    { prepareThreadCheckout },
  ] = await Promise.all([
    import('../storage/settings.ts'),
    import('../mobile/host-mobile-server.ts'),
    import('../mobile/host-remote-chat.ts'),
    import('../mobile/mobile-chat.ts'),
    import('../thread-store.ts'),
    import('../automations/headless-message-assembler.ts'),
    import('../agent-dispatcher.ts'),
    import('@copse/thread-store/writer-lease.ts'),
    import('../thread-checkout-transaction.ts'),
  ])
  // A message from the phone runs here as a turn the host holds, as a
  // schedule's does; its approvals and questions go to the phone.
  const refusal = async (
    projectId: string,
    threadId: string,
    planReview: MobilePlanReview | undefined,
  ): Promise<ThreadRefusal> => {
    const meta = await getThreadMeta(projectId, threadId)
    if (meta === null) return 'missing'
    if (meta.archivedAt !== undefined) return 'archived'
    // The plan the sender reviewed must still be the thread's, as the app checks it.
    if (!admitReviewedMobilePlan(await getLatestThreadPlan(projectId, threadId), planReview).ok)
      return 'plan-changed'
    // A model this host can't run (a ChatGPT plan, a remote agent) waits for the desktop.
    const chosen = (await loadThreadSelection(projectId, threadId))?.model
    const model = chosen ?? defaultModel()
    if (model !== undefined && host.cannotRunModel(model) !== null) return 'model-elsewhere'
    return null
  }
  const defaultModel = (): string | undefined => {
    const model = getSetting<unknown>('model', undefined)
    return typeof model === 'string' ? model : undefined
  }
  // A blank thread gets its checkout before its first message, as the app's does.
  const prepareBlankThread = async (
    projectId: string,
    threadId: string,
    prompt: string,
  ): Promise<void> => {
    const thread = await getProjectThread(projectId, threadId)
    if (thread?.worktreeChoice !== undefined || thread?.messages.length !== 0) return
    await prepareThreadCheckout({
      projectId,
      threadId,
      prompt,
      choice: 'automatic',
      ...(thread.model !== undefined ? { model: thread.model } : {}),
    })
  }
  const messages = new HostPhoneMessages({
    busy: (projectId, threadId): boolean => host.runsThread(projectId, threadId),
    accepting: (): boolean => !host.isRetiring,
    refusal,
    startRefusal: (): ThreadRefusal => {
      const model = defaultModel()
      return model !== undefined && host.cannotRunModel(model) !== null ? 'model-elsewhere' : null
    },
    // A new chat from the phone, as the app's phone path makes one: its checkout
    // is ready before the sender hears it was sent.
    create: async (projectId, prompt): Promise<string> => {
      const threadId = randomUUID()
      const model = defaultModel()
      const now = Date.now()
      const created = await createThreadWithResult(projectId, {
        id: threadId,
        title: fallbackThreadTitle(prompt),
        status: 'idle',
        messages: [],
        usage: { inputTokens: 0, outputTokens: 0 },
        ...(model !== undefined ? { model } : {}),
        createdAt: now,
        updatedAt: now,
      })
      if (!created) throw new Error('the new thread already exists')
      try {
        await prepareBlankThread(projectId, threadId, prompt)
      } catch (error) {
        // The sender keeps the draft to send again: leave no empty thread behind.
        await deleteProjectThread(projectId, threadId).catch(() => undefined)
        throw new NewThreadRefused(error instanceof Error ? error.message : String(error))
      }
      return threadId
    },
    run: async (projectId, threadId, { text, image, planReview }): Promise<'ran' | 'busy'> => {
      const run = createHeadlessAutomationRun(projectId, threadId)
      // The chat's model and reasoning, as the renderer would send them. No
      // execution mode: the chat's mode lives in the window, so a turn sent
      // without it runs Copse managed, with Copse's approvals.
      const selection = await loadThreadSelection(projectId, threadId)
      const written = { started: false }
      try {
        const result = await host.runPhoneTurn(
          {
            projectId,
            threadId,
            payload: {
              userContent:
                image === undefined
                  ? text
                  : [
                      { type: 'image', dataUrl: image },
                      { type: 'text', text },
                    ],
              invokedSkills: [],
              priorTodos: [],
              ...selection,
            },
          },
          run.host,
          async (): Promise<boolean> => {
            // A turn in another process (a turn worker after a quit, an app)
            // holds the thread's writer lease: write nothing, and wait.
            const lease = await readWriterLease(threadDirectoryPath(projectId, threadId), threadId)
            if (lease !== null && lease.owner !== currentWriterLeaseOwner().id) return false
            // Checked again now the thread is held: it may have changed while the message waited.
            const refused = await refusal(projectId, threadId, planReview)
            if (refused !== null) throw new Error(`the thread is ${refused}`)
            // A blank thread gets its checkout first. The sender heard it was
            // sent, so a failed checkout keeps the message and fails the turn.
            try {
              await prepareBlankThread(projectId, threadId, text)
            } catch (error) {
              written.started = true
              await run.appendUserMessage(text, image === undefined ? undefined : [image])
              throw error
            }
            written.started = true
            await run.appendUserMessage(text, image === undefined ? undefined : [image])
            await updateMetaOrThrow(projectId, threadId, { status: 'running', draftPrompt: '' })
            return true
          },
        )
        if (result === 'busy') return 'busy'
        await run.flush()
        // A turn that failed without throwing still shows as failed.
        await updateMetaOrThrow(projectId, threadId, {
          status: run.failure() === null ? 'idle' : 'error',
        })
        return 'ran'
      } catch (error) {
        if (written.started) {
          await run.flush().catch(() => undefined)
          await updateMetaOrThrow(projectId, threadId, { status: 'error' }).catch(() => undefined)
        }
        throw error
      }
    },
    log,
  })
  phoneMessages = messages
  setMobileChatSubmitter((message) => messages.submit(message))
  // The phone's Stop ends a turn here as an app's Stop does.
  const { setMobileRunStopper } = await import('../agent-service.ts')
  setMobileRunStopper((threadId) => {
    host.stopThread(threadId)
  })
  const mobile = new HostMobile({
    // A retiring host serves no phone: the newer app it makes way for does.
    wanted: (): boolean =>
      !host.isRetiring &&
      mobileServedAfterQuit({
        setting: getSetting<unknown>(MOBILE_CONNECTED_WHILE_CLOSED_SETTING, false),
        companionEnabled: mobileCompanionEnabled(),
      }),
    appOpen: copseAppOpen(userDataPath, (): boolean => host.appAttached),
    refreshProfile: (): Promise<void> => host.refreshProfile(true),
    serve: (): ReturnType<typeof startHostMobileServer> =>
      startHostMobileServer({
        remoteChat: defaultHostRemoteChatDependencies(() => host.activeThreadIds()),
      }),
    log,
  })
  mobile.start()
  return mobile
}

/**
 * Host turns claim scripted model responses in this process, so an e2e run's
 * scenarios have to be set here too. Compiled out of release builds.
 */
async function testScenarioDependency(): Promise<Pick<TurnHostDependencies, 'testScenario'>> {
  if (!__COPSE_TEST_SCENARIOS__ || process.env['COPSE_E2E'] !== '1') return {}
  const { runTestScenarioOp, seedTestScenarios } = await import('./turn-host-test-scenarios.ts')
  const seeded = process.env['COPSE_E2E_HOST_SCENARIOS']
  if (seeded) await seedTestScenarios(seeded)
  return { testScenario: runTestScenarioOp }
}

main().then(
  (code) => {
    process.exit(code)
  },
  (error: unknown) => {
    log(
      `could not start: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`,
    )
    process.exit(1)
  },
)
