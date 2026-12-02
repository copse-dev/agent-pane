import { encodeWorkerPhase } from './worker-events.ts'
/**
 * The guest side of a container run (`docs/plans/thread-in-container.md`).
 *
 * Shared by the worker's entry points: `worker-entry.ts` is the product's, and
 * a separate benchmark-only entry (its own file and bundle) is the other.
 * Bundled as a standalone main bundle (`scripts/main-bundles.mts`) and started
 * by the image's entrypoint as an unprivileged user inside a hardened container. It reads the
 * spec and the host's attestation from the read-only run directory, carries the
 * workspace in from the bundle, arms an unattended run on the thread, and drives
 * the product's own headless agent host. It never opens a prompt: the approval
 * handler installed here refuses and counts, and it should count zero — every
 * would-be prompt is either allowed by the contained-effect policy or queued by
 * deferral mode before it could reach a handler.
 *
 * What differs between entries is a {@link WorkerProfile}, supplied in code by
 * the entry point: where the run directory is, how the containment tier is
 * declared, how the workspace arrives, and what the agent is told about its
 * environment. Nothing here reads that choice from the environment, `run.json`
 * or a setting, so the product entry can never be switched into another
 * entry's behaviour.
 */
import { execFileSync, spawn } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { threadContainerRunSpecSchema, type ThreadContainerRunSpec as Spec } from './run-spec.ts'
import { buildGuestProvider } from './guest-provider.ts'
import { buildHostInferenceProvider } from './guest-host-provider.ts'
import { runHeadlessAgent } from '../headless-agent-host.ts'
import {
  armUnattendedRun,
  disarmUnattendedRun,
  setUnattendedRunAttended,
} from '../security/unattended-run.ts'
import { readPendingDeferrals } from '../security/deferred-approval-store.ts'
import { readDecisionLog, persistRecordedDecision } from '../security/decision-log-store.ts'
import { disposeAllAcpSessions } from '../acp/acp-session-pool.ts'
import { storageSet } from '../storage/storage.ts'
import { guestAcpAgentConfig } from './guest-acp-agent.ts'
import type { ThreadContainerAcpHarness } from './thread-container.ts'
import { decodeWithSchema, safeJsonParse } from '@shared/safe-json.ts'
import { restoreAgentLogin } from './agent-login.ts'
import { GUEST_EGRESS_PROXY, GUEST_NO_PROXY, guestEgressProxyUrl } from './egress-rules.ts'
import {
  dependencyInstallEnv,
  dependencyInstallFor,
  type DependencyInstallStep,
  type DependencyInstallSummary,
  volumeTrouble,
} from './guest-install.ts'
import { GUEST_ALLOWED_TOOLS } from './guest-tools.ts'
import { EgressLink } from './egress-link.ts'
import { probeBroker, startGuestEgressProxy } from './guest-egress-proxy.ts'
import type { LLMMessage } from '@shared/types/index.ts'
import type { ExplicitToolAvailability } from '../tool-availability.ts'
import { finalGuestText, foldGuestTurns, type GuestTurn } from './guest-transcript.ts'
import { ellipsize } from '@copse/std/one-line-text.ts'
import { GuestProgress } from './guest-progress.ts'
import { GuestRunControl, type GuestToHostControl } from './run-control.ts'
import { GuestStreamWatch } from './run-watch.ts'
import { bundleCarryOut } from './guest-carry-out.ts'
import { countTokens, failedTurn, newTokenTally, tokensUsed } from './guest-turn.ts'
import { errorMessage } from '@shared/errors.ts'

/**
 * What an entry point decides for its worker. Code-supplied by the entry; see
 * the module comment.
 */
export interface WorkerProfile {
  /** The directory holding `run.json`, and `out/` for the results. */
  runDir: string
  /**
   * Read whatever this entry needs to declare containment (a malformed record
   * is fatal, here, before anything else runs) and return the declaration,
   * which throws to decline.
   */
  prepareContainment(runDir: string): () => Promise<void>
  /**
   * `carry-in`: the checkout arrives as a git bundle and leaves as commits.
   * `in-place`: the workspace is already in the container; it is baselined
   * with git where it stands and nothing is carried out.
   */
  workspace: 'carry-in' | 'in-place'
  /** What the agent is told about its environment, before the task. */
  environmentNote(install: DependencyInstallSummary | null): string
  /**
   * Which of the tools the loop can use exist in this container. The product
   * image ships `rg` and `git`, so its entry states them; an image the product
   * did not build must be probed, because the loop trusts this declaration.
   */
  toolAvailability(): ExplicitToolAvailability
  /**
   * Token cap for the one recovery stream after a reasoning circle is cut. Omitted
   * keeps the product cap; an entry that runs hard, long-reasoning tasks may state
   * a larger one in code.
   */
  reasoningRecoveryMaxTokens?: number
}

/**
 * The worker's log goes to stderr: under brokered egress its stdout is the
 * link to the host (`egress-link.ts`), and a stray line there would corrupt a
 * frame. The host reads both pipes and shows stderr as the run's log.
 */
function say(line: string): void {
  process.stderr.write(line)
}

/**
 * Take the process's stdio for the egress link before anything else can write
 * to it. Stdout's original `write` is what the link uses; the visible
 * `process.stdout` is then pointed at stderr, so a library that logs to it —
 * or a `console.log` anywhere in the bundle — lands in the run's log instead
 * of in the middle of a frame.
 */
function claimStdioLink(onHostGone: (error: Error | undefined) => void): EgressLink {
  const stdout = process.stdout
  const rawWrite = stdout.write.bind(stdout) as (
    chunk: Buffer,
    done?: (error?: Error | null) => void,
  ) => boolean
  const link = new EgressLink(
    process.stdin,
    {
      write: (chunk): boolean => rawWrite(chunk),
      on: (event, listener): void => {
        stdout.on(event, listener)
      },
    },
    { onClose: onHostGone },
  )
  const toStderr = (
    chunk: string | Uint8Array,
    encodingOrDone?: BufferEncoding | ((error?: Error | null) => void),
    done?: (error?: Error | null) => void,
  ): boolean =>
    typeof encodingOrDone === 'function'
      ? process.stderr.write(chunk, encodingOrDone)
      : process.stderr.write(chunk, encodingOrDone, done)
  stdout.write = toStderr
  return link
}

/**
 * The parsed harness as the shared type: zod leaves every optional field
 * `| undefined`, and the config type (under exact optional properties) does
 * not admit that, so the absent ones are dropped rather than carried as
 * explicit undefineds.
 */
function harnessFromSpec(acp: NonNullable<Spec['acp']>): ThreadContainerAcpHarness {
  const { agent } = acp
  return {
    keyEnvName: acp.keyEnvName,
    ...(acp.login !== undefined ? { login: { files: acp.login.files } } : {}),
    agent: {
      id: agent.id,
      title: agent.title,
      command: agent.command,
      enabled: agent.enabled,
      ...(agent.args !== undefined ? { args: agent.args } : {}),
      ...(agent.model !== undefined ? { model: agent.model } : {}),
      ...(agent.permissionMode !== undefined ? { permissionMode: agent.permissionMode } : {}),
      ...(agent.configOptions !== undefined ? { configOptions: agent.configOptions } : {}),
    },
  }
}

type StopReason = 'completed' | 'budget:wall-clock' | 'budget:tokens' | 'aborted' | 'error'

/** When the spec carries no window: the broad cloud floor the desktop falls back to. */
const DEFAULT_GUEST_CONTEXT_WINDOW = 128_000

/** The checkout's path once the spec is read, for the fatal handler's volume probe. */
let workspaceForDiagnosis: string | null = null

/**
 * Guest-side Git, deliberately without the host's internal policy
 * (`security/internal-git-exec.ts`): it runs inside the attested container on
 * the run's own checkout (carried in as a bundle, or baselined in place by
 * `git init`), where the agent can already run any program. The container, not
 * Git configuration, is the boundary here, and carry-out needs `commit`, which
 * the internal allowlist does not admit. Carry-out reaches the host only as a
 * bundle, fetched and applied there under the internal policy.
 */
function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }).trim()
}

function readSpec(runDir: string): Spec {
  const spec = safeJsonParse(
    readFileSync(join(runDir, 'run.json'), 'utf8'),
    decodeWithSchema(threadContainerRunSpecSchema),
  )
  if (spec === null) throw new Error('run.json is not a valid run spec')
  return spec
}

/**
 * In-place workspace (benchmark entry): the files are already where the agent
 * will work and are not a git checkout. Baseline them where they stand so the
 * product's diff and status tools have something to compare against. Returns
 * whether this call created the repository, so it can be removed afterwards.
 */
function baselineInPlace(spec: Spec): { created: boolean } {
  try {
    const created = !existsSync(join(spec.workspace, '.git'))
    if (created) git(spec.workspace, ['init', '--quiet', '--initial-branch=baseline'])
    git(spec.workspace, ['config', 'user.name', 'copse-worker'])
    git(spec.workspace, ['config', 'user.email', 'copse-worker@copse.invalid'])
    git(spec.workspace, ['add', '-A'])
    git(spec.workspace, ['commit', '--quiet', '--allow-empty', '-m', 'baseline'])
    return { created }
  } catch (error) {
    say(`[worker] in-place baseline failed (${errorMessage(error)}); continuing without one\n`)
    return { created: false }
  }
}

function carryIn(spec: Spec, runDir: string): void {
  const bundle = join(runDir, 'carry-in.bundle')
  mkdirSync(spec.workspace, { recursive: true })
  // Start on an unborn placeholder branch: git refuses to fetch into the
  // branch that is checked out, even an unborn one.
  git(spec.workspace, ['init', '--quiet', '--initial-branch=carry-in'])
  git(spec.workspace, ['config', 'user.name', 'copse-worker'])
  git(spec.workspace, ['config', 'user.email', 'copse-worker@copse.invalid'])
  git(spec.workspace, [
    'fetch',
    '--quiet',
    '--no-tags',
    bundle,
    `${spec.carryInRef}:refs/heads/work`,
  ])
  if (spec.rebaseOnto) {
    git(spec.workspace, [
      'fetch',
      '--quiet',
      '--no-tags',
      bundle,
      `${spec.carryInRef}-base:refs/copse/rebase-base`,
    ])
  }
  if (
    spec.rebaseOnto &&
    git(spec.workspace, ['rev-parse', 'refs/copse/rebase-base']) !== spec.rebaseOnto
  ) {
    throw new Error('rebase base mismatch')
  }
  git(spec.workspace, ['checkout', '--quiet', 'work'])
  // The desktop checkout's origin, by address only: nothing here can reach
  // it, and a push is refused before git would try (decision A3).
  if (spec.originUrl !== null) git(spec.workspace, ['remote', 'add', 'origin', spec.originUrl])
  const head = git(spec.workspace, ['rev-parse', 'HEAD'])
  if (head !== spec.carryInBase)
    throw new Error(`carry-in mismatch: ${head} != ${spec.carryInBase}`)
}

/** Longest a dependency install may take before the run goes on without it. */
const INSTALL_TIMEOUT_MS = 20 * 60_000

/** One install step, its output to the log as it comes; resolves with its exit status. */
function runInstallStep(
  step: DependencyInstallStep,
  cwd: string,
  env: NodeJS.ProcessEnv,
  deadline: number,
): Promise<{ code: number | null; signal: NodeJS.Signals | null }> {
  return new Promise((resolveStep) => {
    const child = spawn(step.command, step.args, {
      cwd: step.cwd ?? cwd,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    const onLine = (line: string): void => {
      if (line.trim().length > 0) say(`[install] ${line}\n`)
    }
    for (const stream of [child.stdout, child.stderr]) {
      let pending = ''
      stream.on('data', (chunk: Buffer) => {
        pending += chunk.toString('utf8')
        const lines = pending.split('\n')
        pending = lines.pop() ?? ''
        for (const line of lines) onLine(line)
      })
      stream.on('end', () => {
        if (pending.length > 0) onLine(pending)
      })
    }
    const timer = setTimeout(
      () => {
        say(
          `[worker] dependency step "${step.label}" still running at the install deadline; stopping it\n`,
        )
        child.kill('SIGKILL')
      },
      Math.max(0, deadline - Date.now()),
    )
    child.on('error', (error) => {
      clearTimeout(timer)
      say(`[worker] dependency step "${step.label}" could not start: ${error.message}\n`)
      resolveStep({ code: null, signal: null })
    })
    child.on('exit', (code, signal) => {
      clearTimeout(timer)
      resolveStep({ code, signal })
    })
  })
}

/**
 * The checkout's own install, once, before the agent (decision A9): fetch and
 * link with scripts off, then native builds and the project's own lifecycle
 * scripts as best effort. A failure is said and the run goes on — with
 * whatever was installed in place, because an agent with most of
 * `node_modules` can still do most things, and the log names what failed.
 */
async function installDependencies(
  workspace: string,
  proxy: { url: string; noProxy: string } | null,
): Promise<DependencyInstallSummary> {
  const install = dependencyInstallFor(workspace)
  if (install === null) {
    say('[worker] no lockfile to install from (pnpm-lock.yaml or package-lock.json); skipping\n')
    return { lockfile: null, failed: [], aborted: false }
  }
  // node-gyp builds against this Node's own headers (the image ships them
  // beside the binary) rather than fetching them from nodejs.org.
  const env = dependencyInstallEnv(process.env, proxy, {
    nodeDir: dirname(dirname(process.execPath)),
  })
  const startedAt = Date.now()
  const deadline = startedAt + INSTALL_TIMEOUT_MS
  const failed: string[] = []
  process.stderr.write(encodeWorkerPhase('installing'))
  say(`[worker] installing dependencies from ${install.lockfile}\n`)
  for (const step of install.steps) {
    if (step.when !== undefined && !step.when()) continue
    say(`[worker] dependency step: ${step.label} (${step.command} ${step.args.join(' ')})\n`)
    const { code, signal } = await runInstallStep(step, workspace, env, deadline)
    if (code === 0) continue
    const how = signal ?? `exit ${String(code)}`
    if (step.required) {
      say(
        `[worker] dependency install FAILED at "${step.label}" (${how}) after ${String(Math.round((Date.now() - startedAt) / 1000))}s; what was fetched stays in place\n`,
      )
      return { lockfile: install.lockfile, failed: [...failed, step.label], aborted: true }
    }
    failed.push(step.label)
    say(`[worker] dependency step "${step.label}" failed (${how}); continuing\n`)
  }
  const seconds = Math.round((Date.now() - startedAt) / 1000)
  if (failed.length === 0) {
    say(`[worker] dependencies installed in ${String(seconds)}s\n`)
  } else {
    say(
      `[worker] dependencies installed in ${String(seconds)}s with ${String(failed.length)} step(s) failed (${failed.join(', ')}); packages whose scripts failed may not work\n`,
    )
  }
  return { lockfile: install.lockfile, failed, aborted: false }
}

/** Commit whatever the agent left uncommitted, then bundle everything since carry-in. */
function carryOut(spec: Spec, runDir: string): string[] {
  return bundleCarryOut(
    git,
    spec.workspace,
    spec.carryInBase,
    join(runDir, 'out', 'carry-out.bundle'),
  )
}

function finalAssistantText(messages: readonly LLMMessage[]): string {
  const message = messages.findLast((candidate) => candidate.role === 'assistant')
  return message && typeof message.content === 'string' ? message.content.trim() : ''
}

/**
 * A non-dumpable process's /proc files belong to root, whoever runs it. The
 * directory itself does not (the kernel exempts it), so ask about `environ`.
 */
function procSelfIsRootOwned(): boolean {
  try {
    return statSync('/proc/self/environ').uid === 0
  } catch {
    return false
  }
}

/** The run's provider key, from the host over the stdio link; never from the environment. */
async function collectRunKey(link: EgressLink | null): Promise<string> {
  if (!link) throw new Error('the run has a key but no link to the host to collect it over')
  const key = await link.requestKey()
  if (key.length === 0) throw new Error("the host did not hand over the run's key")
  return key
}

export function runContainerWorker(profile: WorkerProfile): void {
  workerMain(profile).then(
    () => {
      say('[worker] exiting\n')
      leave(0)
    },
    (error: unknown) => {
      console.error('[worker] fatal:', error)
      // A filesystem error under the checkout usually means the volume, not
      // the file; say so beside the stack that blamed the file.
      if (workspaceForDiagnosis !== null) {
        const trouble = volumeTrouble(workspaceForDiagnosis)
        if (trouble !== null) console.error(`[worker] ${trouble}`)
      }
      leave(1)
    },
  )
}

async function workerMain(profile: WorkerProfile): Promise<void> {
  const runDir = profile.runDir
  // The home is a directory on the run's volume that does not exist until
  // the worker makes it (decision A9); private to the worker, as a home is.
  mkdirSync(homedir(), { recursive: true, mode: 0o700 })
  // First, before any client exists: the link to the host over this process's
  // stdio, and the loopback proxy every outbound byte goes through. Node's
  // env-proxy dispatcher was pointed at the proxy's address when the process
  // started and only connects on the first request.
  let hostGone: ((error: Error | undefined) => void) | null = null
  const link =
    process.env['COPSE_HOST_LINK'] === 'stdio'
      ? claimStdioLink((error) => {
          hostGone?.(error)
        })
      : null
  const tokenEnv = process.env['COPSE_EGRESS_TOKEN']
  const egressToken = tokenEnv !== undefined && tokenEnv.length > 0 ? tokenEnv : null
  let proxyRefusals = 0
  const tunnelFailures = new Set<string>()
  const egressProxy =
    link && process.env['COPSE_EGRESS'] === 'stdio'
      ? await startGuestEgressProxy(link, GUEST_EGRESS_PROXY, {
          ...(egressToken ? { token: egressToken } : {}),
          onRefused: (target) => {
            proxyRefusals += 1
            say(`[egress] refused without the run token: ${target}\n`)
          },
          // Each distinct failure once: the agent retries, the log need not.
          onTunnelError: (target, reason) => {
            const line = `[egress] ${target}: ${reason}`
            if (tunnelFailures.has(line)) return
            tunnelFailures.add(line)
            say(`${line}\n`)
          },
        })
      : null
  if (link) {
    // One round trip before anything depends on it, so a link the host is not
    // reading fails the run now, by name, rather than as a 403 on the agent's
    // first request and a run that "completes" having reached nothing.
    try {
      await probeBroker(link)
    } catch (error) {
      const reason = errorMessage(error)
      await egressProxy?.close()
      throw new Error(
        `egress broker unreachable over the container's stdio: ${reason}. Nothing in the guest can leave the container until the host answers.`,
        { cause: error },
      )
    }
  }
  // The token stays in this process's memory and in the agent's explicit env
  // (decision A7). Node's env-proxy dispatcher captured the proxy URL at
  // startup, so the worker's own clients keep working; every child spawned
  // from here on inherits no proxy and no token, so a shell command in the
  // guest has no route out. (A child can still read this process's initial
  // environment from /proc — same uid — which is the residual A7 records.)
  const agentProxyUrl = egressProxy ? guestEgressProxyUrl(egressToken) : null
  if (egressToken) {
    // The execute-only node makes this process non-dumpable, which the kernel
    // shows as a root-owned /proc/self/environ. A runtime that does not enforce that
    // (a user-space kernel, an extra capability) leaves the token readable to
    // same-uid shell commands, as it was before; say so in the run's log.
    say(
      `[worker] token isolation: ${procSelfIsRootOwned() ? 'on (worker is non-dumpable)' : 'OFF (worker is dumpable; shell commands can read its environment)'}\n`,
    )
  }
  for (const name of [
    'HTTPS_PROXY',
    'HTTP_PROXY',
    'https_proxy',
    'http_proxy',
    'COPSE_EGRESS_TOKEN',
  ]) {
    if (process.env[name] !== undefined) process.env[name] = ''
  }
  say(
    `[worker] egress proxy ${egressProxy ? `on ${egressProxy.address.host}:${String(egressProxy.address.port)}${egressToken ? ', token-gated' : ''}, broker reachable over stdio` : link ? 'off (the link carries only the run key)' : 'off (no link to the host)'}\n`,
  )
  const spec = readSpec(runDir)
  const declareContainment = profile.prepareContainment(runDir)
  // The run's key is collected over the link now, before this process has
  // spawned anything (the carry-in is the first child), and the host hands
  // it over only once (decision A17). It was never in this process's
  // environment, so no later process in the guest can read it from /proc.
  // Under an ACP harness it reaches exactly one child — the agent — as the
  // one entry of its explicit env map.
  if (spec.hostInference && (!link || spec.provider || spec.acp || spec.apiKeyOverLink))
    throw new Error('Invalid host inference configuration')
  const apiKey = spec.apiKeyOverLink ? await collectRunKey(link) : ''
  if (spec.acp) {
    say(`[worker] harness: ACP agent ${spec.acp.agent.id} (${spec.acp.agent.command})\n`)
  }

  say(`[worker] run ${spec.runtimeId} thread ${spec.threadId}\n`)
  workspaceForDiagnosis = spec.workspace
  const toolAvailability = profile.toolAvailability()
  say(
    `[worker] tools: rg=${String(toolAvailability.rg)} git=${String(toolAvailability.git)} gh=${String(toolAvailability.gh)}\n`,
  )
  let inPlace: { created: boolean } | null = null
  if (profile.workspace === 'in-place') {
    if (toolAvailability.git) {
      inPlace = baselineInPlace(spec)
      say(`[worker] workspace ${spec.workspace} baselined in place\n`)
    } else {
      say(`[worker] no git in this container; workspace ${spec.workspace} has no baseline\n`)
    }
  } else {
    carryIn(spec, runDir)
    say(`[worker] carried in ${spec.carryInBase.slice(0, 12)}\n`)
  }
  let installSummary: DependencyInstallSummary | null = null
  if (spec.installDependencies) {
    installSummary = await installDependencies(
      spec.workspace,
      agentProxyUrl ? { url: agentProxyUrl, noProxy: GUEST_NO_PROXY } : null,
    )
    // An install that failed because the volume stopped taking writes is
    // not a run to go on with: the agent would find a checkout it cannot
    // change, and the next thing to fail would blame itself.
    if (installSummary.aborted) {
      const trouble = volumeTrouble(spec.workspace)
      if (trouble !== null) throw new Error(trouble)
    }
  }
  // The agent is told what it has and what it cannot do, before the task.
  const prompt = `${profile.environmentNote(installSummary)}\n\nTask:\n${spec.prompt}`
  if (spec.acp?.login) {
    // The user's sign-in, staged by the host: into this throwaway home, private
    // to the worker, before the agent can look for it.
    const restored = restoreAgentLogin(runDir, homedir(), spec.acp.login.files)
    say(
      `[worker] sign-in restored: ${restored.map((d) => `~/${d}`).join(', ') || 'nothing found'}\n`,
    )
  }

  // The decision log and the deferred queue key off the active project; point
  // them at this run's project so both land in the mounted state directory.
  storageSet('activeProjectId', spec.projectId)
  storageSet('projects', [{ id: spec.projectId, path: spec.workspace }])

  let declineReason: string | null = null
  try {
    // The host's record, checked against what this process can see of its
    // own confinement: an engine that dropped a flag is caught here.
    await declareContainment()
  } catch (error) {
    declineReason = errorMessage(error)
    say(`[worker] container containment NOT declared: ${declineReason}\n`)
  }

  // No nested sandbox (decision A7): the container is the boundary, and a
  // per-command bubblewrap inside it cost the container its default seccomp
  // and AppArmor profiles for no confinement the guest did not already have.
  const projectSandbox = false
  say('[worker] project sandbox: none; the container is the sandbox\n')

  armUnattendedRun(spec.threadId, {
    runtimeId: spec.runtimeId,
    budgets: spec.budgets,
  })
  // Who answers the run's questions, as the host says (R5): nobody, until
  // someone attends from the window.
  const control = link
    ? new GuestRunControl(
        (payload) => {
          link.control(payload)
        },
        (attended) => {
          setUnattendedRunAttended(spec.threadId, attended)
        },
        say,
      )
    : null
  if (control) {
    link?.listenControl((payload) => {
      control.receive(payload)
    })
  }
  // What the turn has come to so far, for a window watching the run (R5).
  const watch = link
    ? new GuestStreamWatch((messages) => {
        const message: GuestToHostControl = { t: 'transcript', messages }
        link.control(JSON.stringify(message))
      })
    : null

  let promptsAttempted = 0
  // A holder rather than a bare `let`: the timer and signal handlers below
  // assign it, which control-flow narrowing cannot see.
  const stop: { reason: StopReason } = { reason: 'completed' }
  let errorText: string | undefined
  const tokens = newTokenTally()
  const controller = new AbortController()
  // Leave the host a margin to collect the result before it stops the container.
  const selfDeadline = Math.max(1_000, spec.budgets.wallClockMs - 20_000)
  const timer = setTimeout(() => {
    stop.reason = 'budget:wall-clock'
    controller.abort()
  }, selfDeadline)
  const onSignal = (): void => {
    if (stop.reason === 'completed') stop.reason = 'aborted'
    controller.abort()
  }
  process.on('SIGTERM', onSignal)
  process.on('SIGINT', onSignal)
  // The host closing the link — or dying — is the same thing as a stop: the
  // guest's only way out is gone, and no one is waiting for the result.
  hostGone = (error): void => {
    say(`[worker] egress link closed by the host${error ? ` (${error.message})` : ''}; stopping\n`)
    onSignal()
  }

  let messages: readonly LLMMessage[] = []
  let allTurns: readonly GuestTurn[] = []
  let toolNames: readonly string[] = []
  // The run's only live signal: tool calls as they happen, text when the
  // agent pauses to act (A14).
  const progress = new GuestProgress(say)
  try {
    process.stderr.write(encodeWorkerPhase('running'))
    const runTurn = (
      turnPrompt: typeof prompt,
      priorMessages: readonly LLMMessage[],
    ): ReturnType<typeof runHeadlessAgent> =>
      runHeadlessAgent(
        {
          workspaceRoot: spec.workspace,
          model: spec.model,
          settings: {
            autoRunSandboxCommands: true,
            browserToolsEnabled: false,
            bundledCursorSkillsEnabled: false,
            cursorHooksEnabled: false,
            skillsEnabled: false,
            subagentsEnabled: false,
            safetyClassifierEnabled: false,
            safeInstallEnabled: false,
            // The one agent this run may drive, registered in the run's own
            // settings overlay so `getAcpAgent` finds it and nothing else.
            ...(spec.acp
              ? {
                  registeredAcpAgents: [
                    guestAcpAgentConfig(harnessFromSpec(spec.acp), apiKey, agentProxyUrl),
                  ],
                }
              : {}),
          },
          enabledPluginIds: [],
          toolAvailability,
          loadMcpServers: false,
          // Only supported local coding tools. Desktop services and external
          // write tools remain with the parent; new tools are absent by default.
          includeTools: GUEST_ALLOWED_TOOLS,
          workspaceTrusted: true,
          interaction: {
            approve: (request) => {
              // Attended (R5): the window answers. A question asked as the run
              // went unattended again comes back unavailable, and is deferred.
              if (control?.attended === true) return control.approve(request)
              promptsAttempted += 1
              say(`[worker] PROMPT REACHED HANDLER (refused): ${request.title}\n`)
              return Promise.resolve({ approved: false, remember: false })
            },
            // Questions to the user wait for review, attended or not: only
            // approvals cross to the window.
            askUser: (request) =>
              Promise.resolve({ answers: request.questions.map(() => ''), deferred: true }),
            stagedDiff: () => Promise.resolve(true),
          },
          ...(spec.maxSteps !== null || profile.reasoningRecoveryMaxTokens !== undefined
            ? {
                limits: {
                  ...(spec.maxSteps !== null
                    ? {
                        maxSteps: spec.maxSteps,
                        maxLlmCalls: spec.maxSteps,
                        adaptiveExtensions: false,
                      }
                    : {}),
                  ...(profile.reasoningRecoveryMaxTokens !== undefined
                    ? { reasoningRecoveryMaxTokens: profile.reasoningRecoveryMaxTokens }
                    : {}),
                },
              }
            : {}),
        },
        {
          prompt: turnPrompt,
          ...(priorMessages.length > 0 ? { priorMessages } : {}),
          threadId: spec.threadId,
          projectId: spec.projectId,
          signal: controller.signal,
          onChunk: (chunk) => {
            progress.handle(chunk)
            watch?.add(chunk)
            // The ceiling binds on the agent's live context report as well as
            // on usage, which an ACP harness only sends once the turn is over.
            countTokens(tokens, chunk)
            if (tokensUsed(tokens) > spec.budgets.tokenCeiling && !controller.signal.aborted) {
              stop.reason = 'budget:tokens'
              controller.abort()
            }
          },
        },
        // The desktop's own resolution of the model, built here from its
        // description with the run's one key.
        {
          recordDecision: persistRecordedDecision,
          ...(spec.hostInference && link
            ? {
                provider: buildHostInferenceProvider(link),
                contextWindow: spec.contextWindow ?? DEFAULT_GUEST_CONTEXT_WINDOW,
              }
            : spec.provider !== null
              ? {
                  provider: buildGuestProvider(spec.provider, apiKey || null),
                  contextWindow: spec.contextWindow ?? DEFAULT_GUEST_CONTEXT_WINDOW,
                }
              : {}),
        },
      )
    // The first turn, then each follow-up the window sent while it ran
    // (R5 step 3), in the order they came, until one fails or the run stops.
    const turns: GuestTurn[] = []
    allTurns = turns
    let turnPrompt: typeof prompt = prompt
    let followUp: string | null = null
    for (;;) {
      const result = await runTurn(turnPrompt, messages)
      messages = result.messages
      turns.push({ followUp, chunks: result.chunks })
      toolNames = [...new Set([...toolNames, ...result.toolNames])]
      // A failed turn comes back as the result's outcome, not a rejection;
      // without this the run would report completed with whatever it had.
      const failure = failedTurn(result.turnOutcome)
      if (failure !== null && stop.reason === 'completed') {
        stop.reason = 'error'
        errorText = failure
      }
      if (stop.reason !== 'completed') break
      followUp = control?.nextFollowUp() ?? null
      if (followUp === null) break
      say(`[worker] following up: ${ellipsize(followUp.replace(/\s+/g, ' '), 120)}\n`)
      watch?.followUp(followUp)
      turnPrompt = followUp
    }
  } catch (error) {
    if (stop.reason === 'completed') {
      stop.reason = 'error'
      errorText = errorMessage(error)
    }
  } finally {
    progress.flush()
    watch?.close()
    const unrun = control?.dropFollowUps() ?? 0
    if (unrun > 0) {
      say(`[worker] ${String(unrun)} follow-up(s) from the window not run: the run stopped first\n`)
    }
    clearTimeout(timer)
    process.off('SIGTERM', onSignal)
    process.off('SIGINT', onSignal)
    hostGone = null
    control?.close()
    disarmUnattendedRun(spec.threadId)
    // The desktop keeps an agent's session alive between turns; the guest has
    // no next turn, and a live child would keep this process from exiting.
    await disposeAllAcpSessions()
    await egressProxy?.close()
    if (proxyRefusals > 0) {
      say(`[worker] ${String(proxyRefusals)} proxy request(s) refused for want of the run token\n`)
    }
  }

  const deferrals = (
    await readPendingDeferrals({ projectId: spec.projectId, threadId: spec.threadId })
  ).map((entry) => ({
    id: entry.id,
    title: entry.title,
    subject: entry.subject,
    ...(entry.reasons ? { reasons: entry.reasons } : {}),
  }))
  // What the contained policy refused, from the run's own decision log: host
  // escapes, and under an ACP harness the outward effects that could not be
  // queued for replay. The log is the source so a refusal cannot go unreported.
  process.stderr.write(encodeWorkerPhase('collecting'))
  const denials = (await readDecisionLog(spec.projectId).catch(() => []))
    .filter(
      (event) =>
        event.verdict === 'blocked' &&
        event.scope === 'container' &&
        (event.threadId === undefined || event.threadId === spec.threadId),
    )
    .map((event) => ({ subject: event.subject, reasons: event.reasons ?? [] }))
  const outDir = join(runDir, 'out')
  mkdirSync(outDir, { recursive: true })
  const commits = profile.workspace === 'in-place' ? [] : carryOut(spec, runDir)
  // The in-place baseline was only for the agent's own tools; the checkout's
  // owner (a benchmark verifier) should find the workspace as the agent left it.
  if (inPlace?.created) rmSync(join(spec.workspace, '.git'), { recursive: true, force: true })
  writeFileSync(join(outDir, 'messages.json'), `${JSON.stringify(messages, null, 2)}\n`)
  // The run's timeline for the thread that launched it (A13): the stream,
  // folded and bounded, beside the raw history.
  const transcript = foldGuestTurns(allTurns)
  writeFileSync(join(outDir, 'transcript.json'), `${JSON.stringify(transcript, null, 2)}\n`)
  writeFileSync(
    join(outDir, 'result.json'),
    `${JSON.stringify(
      {
        threadId: spec.threadId,
        stopReason: stop.reason,
        ...(errorText !== undefined ? { error: errorText } : {}),
        usage: { inputTokens: tokens.inputTokens, outputTokens: tokens.outputTokens },
        harness: spec.acp ? { acp: spec.acp.agent.id } : 'copse',
        promptsAttempted,
        deferrals,
        denials,
        commits,
        containment: { declared: declineReason === null, declineReason, projectSandbox },
        toolNames,
        // The agent's last report, as the desktop would show it; the raw
        // assistant text is the fallback for a stream that carried no prose.
        finalText: finalGuestText(transcript) || finalAssistantText(messages),
        envKeys: Object.keys(process.env).sort(),
      },
      null,
      2,
    )}\n`,
  )
  say(
    `\n[worker] done: ${stop.reason}; prompts=${String(promptsAttempted)} deferrals=${String(deferrals.length)} denials=${String(denials.length)} commits=${String(commits.length)}\n`,
  )
  if (!existsSync(join(outDir, 'result.json'))) throw new Error('result.json was not written')
}

/**
 * Leave once the log has drained. The process would otherwise sit on its
 * open handles — the stdio link's stdin above all, and any background child
 * the agent left behind — and the first run with a real install did exactly
 * that: "done" at minute twenty, killed by the wall-clock deadline at minute
 * a hundred and twenty. `--init` reaps whatever the agent left running once
 * this process is gone.
 */
function leave(code: number): void {
  process.stderr.write('', () => {
    process.exit(code)
  })
}
