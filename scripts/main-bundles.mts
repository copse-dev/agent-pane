/**
 * Main-process bundles that run as their own OS process.
 *
 * `dist/main/index.js` reaches each of these by *path* — spawned, exec'd, or
 * handed to another program — instead of importing it. Nothing links them into
 * another bundle, so a missing emit is invisible to the build, to typecheck and
 * to every unit test; it only surfaces when the feature runs, as a
 * `MODULE_NOT_FOUND` from a child process the user never sees launched.
 *
 * They live in one list because the two builders drifted: `build.mts` emitted
 * all four, `dev.mts` emitted none of them (`sandbox-fs-worker.js` had no build
 * context at all, and `plugin-tool-worker.js` had one that was never rebuilt or
 * watched). A `dist/` filled only by `npm run dev` — a fresh worktree, a clean
 * clone — therefore shipped a main process whose sandboxed `fs:*` calls could
 * not work: every file-tree listing and file preview failed, and each attempt
 * re-spawned two doomed Electron processes (the persistent worker plus its
 * one-shot fallback). Adding an entry point to only one of the builders is the
 * bug; this list makes that impossible.
 */
export interface StandaloneMainBundle {
  /** Repo-relative entry point. */
  entry: string
  /** Repo-relative output, next to `dist/main/index.js` where the runtime looks. */
  outfile: string
  /** Distributed as data, never spawned from the desktop bundle itself. */
  compressReleasePayload?: true
  /**
   * Emitted next to `outfile` so Node's CJS `getNearestParentPackageJSON` walk
   * terminates inside the sandbox allow-list. The sandbox-fs worker runs under
   * seatbelt with read access to only its own directory and the workspace root:
   * with no `package.json` beside the bundle, Node walks up the ancestor chain
   * probing for one, an ancestor probe hits EPERM, and Node treats that as a
   * fatal `ERR_INVALID_PACKAGE_CONFIG` before the worker's code ever runs. The
   * persistent server then falls back to a one-shot spawn, which dies the same
   * way — a file-tree walk launches dozens of doomed processes and stalls the
   * main loop.
   */
  manifest?: { type: 'commonjs' }
  /**
   * Replaces the main bundle's `external` list. A bundle that runs somewhere
   * without the app's node_modules must carry everything the main bundle
   * leaves behind, except what it deliberately stages beside itself.
   */
  external?: string[]
  /** Extra module aliases, merged over the shared `@shared` alias. */
  alias?: Record<string, string>
  /**
   * esbuild log levels this bundle sets over the main bundle's, by message
   * id. A bundle that must carry a package the main bundle leaves external
   * inherits that package's bundling warnings, and says here which it accepts.
   */
  logOverride?: Record<string, 'silent' | 'warning' | 'error'>
}

export const STANDALONE_MAIN_BUNDLES: StandaloneMainBundle[] = [
  {
    entry: 'src/main/services/thread-request-search-worker.ts',
    outfile: 'dist/main/thread-request-search-worker.js',
  },
  {
    entry: 'scripts/apple-desktop-guest.mts',
    outfile: 'dist/main/apple-desktop-guest.cjs',
    external: [],
  },
  {
    entry: 'src/main/services/remote/openai-git-worker-entry.ts',
    outfile: 'dist/main/openai-git-worker.cjs',
    external: [],
  },
  // Seatbelt/bubblewrap-wrapped filesystem worker behind every sandboxed `fs:*`
  // IPC — both the long-lived server and the one-shot fallback exec this path.
  // The manifest pins Node's package.json resolution to this directory: under
  // seatbelt the ancestor walk otherwise dies on EPERM (see `manifest` above).
  {
    entry: 'src/main/project-sandbox/sandbox-fs-worker.ts',
    outfile: 'dist/main/sandbox-fs-worker.js',
    manifest: { type: 'commonjs' },
  },
  {
    entry: 'src/main/services/plugins/plugin-tool-worker.ts',
    outfile: 'dist/main/plugin-tool-worker.js',
  },
  // The package firewall wrapper every package install runs behind
  // (docs/plans/package-firewall.md). Worktree preparation execs it inside its
  // sandbox, so it gets the same package.json manifest as the sandbox-fs worker.
  {
    entry: 'src/main/services/security/package-firewall/firewall-cli.ts',
    outfile: 'dist/main/package-firewall.js',
    manifest: { type: 'commonjs' },
  },
  // Continues a turn the app handed off when it quit
  // (docs/plans/local-turn-worker.md). Run with the app's own binary under
  // ELECTRON_RUN_AS_NODE, detached, so it outlives the app; must bundle free of
  // electron for the same reason as the probe worker below.
  {
    entry: 'src/main/services/turn-worker/turn-worker-entry.ts',
    outfile: 'dist/main/turn-worker.js',
  },
  // The resident turn host: runs every turn the app sends it, for any thread, so
  // the app going away does not interrupt them (docs/plans/local-turn-worker.md,
  // "Every turn in a turn host"). Started like the turn worker, and bundled free
  // of electron for the same reason.
  {
    entry: 'src/main/services/turn-host/turn-host-entry.ts',
    outfile: 'dist/main/turn-host.js',
  },
  // The host side of one container run, in its own process so the run does not
  // depend on the app staying open (docs/plans/local-turn-worker.md, "Container
  // runs"). Started like the turn worker, and bundled free of electron for the
  // same reason.
  {
    entry: 'src/main/services/container-runtime/run-host-entry.ts',
    outfile: 'dist/main/container-run-host.js',
  },
  // Runs the ACP model/mode probe under its OWN SandboxManager so a background
  // probe cannot widen the app's process-global network allowlist (see
  // docs/plans/sandbox-network-scope-isolation.md). Must bundle free of electron
  // and node-pty, which a parse check alone would not catch — the natives fail
  // at require time, not parse time.
  {
    entry: 'src/main/services/acp/acp-probe-worker.ts',
    outfile: 'dist/main/acp-probe-worker.js',
  },
  // Owns ASRT for one long-lived sandboxed ACP session and relays the agent's
  // stdio, keeping its network allowlist out of the Electron main process.
  {
    entry: 'src/main/services/acp/acp-session-host-worker.ts',
    outfile: 'dist/main/acp-session-host-worker.js',
  },
  // The stdio MCP server an ACP agent without http MCP spawns to reach Copse's
  // native-tool bridge. The agent may run sandboxed, so it gets the manifest
  // that stops Node's package.json walk at its own directory.
  {
    entry: 'src/main/services/acp/acp-bridge-stdio-relay.ts',
    outfile: 'dist/main/acp-bridge-relay.js',
    manifest: { type: 'commonjs' },
  },
  // Owns ASRT for one approved loopback-binding background task. ASRT's
  // process-global proxy config must never widen an already-running contained
  // command in Electron main.
  {
    entry: 'src/main/project-sandbox/port-binding-worker.ts',
    outfile: 'dist/main/port-binding-worker.js',
  },
  // Per-download host for remote artifact images
  // (docs/plans/sandboxed-artifact-image-downloads.md): owns its own ASRT
  // manager and egress proxy so a download never widens main's network scope.
  {
    entry: 'src/main/services/remote/artifact-image/host-entry.ts',
    outfile: 'dist/main/artifact-image-host.js',
  },
  // The ASRT-confined downloader the host starts. It reads only its own
  // directory and the runtime, so it gets the package.json manifest that stops
  // Node's ancestor walk at the sandbox boundary (see `manifest` above).
  {
    entry: 'src/main/services/remote/artifact-image/downloader-entry.ts',
    outfile: 'dist/main/artifact-image-downloader.js',
    manifest: { type: 'commonjs' },
  },
  // No esbuild `banner` for this one: askpass-helper.ts already starts with
  // `#!/usr/bin/env node` and esbuild preserves a source hashbang verbatim.
  // Adding the banner too put a second `#!…` on line 2 of the bundle, where it
  // is not a hashbang but a syntax error — every SSH password/passphrase/host-key
  // prompt died in the helper, so OpenSSH silently skipped the prompt and burned
  // through auth attempts instead.
  {
    entry: 'src/main/services/ssh-workspace/askpass-helper.ts',
    outfile: 'dist/main/ssh-askpass-helper.js',
  },
  // The guest side of code mode: runs a thread's TypeScript cells inside its
  // code-cell container and forwards their tool calls to the host over the
  // container's stdio. Copied into the code-cell image, where no node_modules
  // exist, so nothing stays external.
  {
    entry: 'src/main/services/code-mode/code-cell-runner.ts',
    outfile: 'dist/main/code-cell-runner.cjs',
    external: [],
  },
  // The guest side of an unattended container run
  // (docs/plans/thread-in-container.md). Copied into the worker image and
  // executed by Node inside the container, where the app's node_modules do
  // not exist: only the sandbox runtime stays external (the image stages it
  // beside the bundle, because it locates helper files by path at run time),
  // and node-pty resolves to a stub because the worker offers no PTY.
  {
    entry: 'src/main/services/container-runtime/worker-entry.ts',
    outfile: 'dist/main/thread-container-worker.cjs',
    compressReleasePayload: true,
    // jsdom's own `require.resolve('./xhr-sync-worker.js')` is marked external
    // (rather than bundled or its warning downgraded) alongside the sandbox
    // runtime: jsdom (behind the fetch_url tool) is external to the main
    // bundle and bundled here, and it resolves its synchronous-XHR helper by
    // path at run time. The worker never issues a synchronous XHR, so the
    // helper stays unresolved at build time exactly as it is today — marking
    // it external only stops esbuild from warning about that, it does not
    // add the file to the bundle or change what the worker can do at runtime.
    external: ['@anthropic-ai/sandbox-runtime', './xhr-sync-worker.js'],
    alias: { 'node-pty': 'src/main/services/container-runtime/node-pty-stub.cjs' },
  },
  // The turn host as it runs on an SSH workspace host
  // (docs/plans/harness-worker-roadmap.md, R3): uploaded there and run by the
  // host's own Node, where the app's node_modules and natives do not exist.
  // Bundled self-contained like the container worker above, for the same
  // reasons and with the same two exceptions.
  {
    entry: 'src/main/services/turn-host/turn-host-entry.ts',
    outfile: 'dist/main/ssh-worker.cjs',
    compressReleasePayload: true,
    external: ['@anthropic-ai/sandbox-runtime', './xhr-sync-worker.js'],
    alias: {
      'node-pty': 'src/main/services/container-runtime/node-pty-stub.cjs',
      '@napi-rs/keyring': 'src/main/services/ssh-worker/keyring-stub.cjs',
    },
  },
]

/**
 * The turn host as the desktop shell's sidecar starts it, on the Node that
 * runs the sidecar rather than Electron's (`docs/plans/desktop-shell-client.md`,
 * step 3, G4). Self-contained like the SSH worker above, so it needs none of
 * the app's packaged JavaScript, except what cannot be bundled: the sandbox
 * runtime (it finds its helper files by path) and the two native modules,
 * which are Node-API addons, so one binary loads in Electron and in plain Node.
 * Unlike the SSH worker it keeps node-pty and the keyring: it runs on this
 * machine, with this machine's keys.
 */
export const SIDECAR_TURN_HOST_BUNDLE = {
  entry: 'src/main/services/turn-host/turn-host-entry.ts',
  outfile: 'dist/sidecar/turn-host.js',
  external: [
    '@anthropic-ai/sandbox-runtime',
    'node-pty',
    '@napi-rs/keyring',
    './xhr-sync-worker.js',
  ],
} as const satisfies StandaloneMainBundle
