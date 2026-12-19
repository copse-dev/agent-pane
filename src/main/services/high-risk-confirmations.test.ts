import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import {
  rememberedApprovalConfirmation,
  pluginInstallConfirmation,
  automationGrantConfirmation,
  commandLine,
  enableMcpServerConfirmation,
  OncePerRun,
  userMcpServerConfirmation,
  workspaceTrustConfirmation,
} from './high-risk-confirmations.ts'

describe('high-risk confirmation text', () => {
  it('shows a remembered request with its warning, details and scope note', () => {
    const confirmation = rememberedApprovalConfirmation({
      title: 'Run tool?',
      body: '{\n  "path": "a"\n}',
      bodyAdvice: 'Arguments go to the server.',
      bodyMarkdown: '**Changes** files',
      bodyFooter: 'Remembering covers every thread.',
      rememberSubject: 'tool x',
    })
    assert.deepEqual(
      confirmation.rows.map((row) => [row.label, row.value]),
      [
        ['Allow from now on', 'tool x'],
        ['Warning', 'Arguments go to the server.'],
        ['This request', '{\n  "path": "a"\n}'],
        ['Details', '**Changes** files'],
        ['Note', 'Remembering covers every thread.'],
      ],
    )
  })

  it('names the exact plugin revision and every skill it installs', () => {
    const confirmation = pluginInstallConfirmation({
      operation: 'install',
      pluginId: 'acme.tools',
      name: 'Tools',
      publisher: 'Acme',
      revision: 'abc123',
      contentHash: 'sha256-xyz',
      skillCount: 2,
      skills: ['lint', 'format'],
      mcpServers: [],
      warnings: [],
    })
    const rows = new Map(confirmation.rows.map((row) => [row.label, row.value]))
    assert.equal(rows.get('Plugin ID'), 'acme.tools')
    assert.equal(rows.get('Revision'), 'abc123')
    assert.equal(rows.get('Content hash'), 'sha256-xyz')
    assert.equal(rows.get('Skills (2)'), 'lint\nformat')
  })

  it('quotes command words that a shell would split, and nothing else', () => {
    assert.equal(commandLine('npx', ['-y', '@scope/pkg@1.2.3']), 'npx -y @scope/pkg@1.2.3')
    assert.equal(commandLine('sh', ['-c', "echo 'hi'; id"]), `sh -c 'echo '\\''hi'\\''; id'`)
  })

  it('lists hooks outside the sandbox and says when no sandbox is active', () => {
    const confirmation = workspaceTrustConfirmation(
      '/repo',
      [],
      [{ event: 'PreToolUse', command: 'make check' }],
      false,
    )
    assert.deepEqual(confirmation.rows.at(-1), {
      label: 'Hook outside the sandbox (PreToolUse)',
      value: 'make check',
    })
    assert.match(confirmation.summary, /no sandbox is active/)
  })

  it('shows the folder and masked environment of a project MCP server', () => {
    const rows = workspaceTrustConfirmation('/repo', [
      {
        name: 'files',
        transport: 'stdio',
        command: 'node',
        args: ['srv.js'],
        cwd: '/repo/tools',
        env: { NODE_OPTIONS: '--require ./x.js', API_TOKEN: 'aaaaaaaa7890' },
      },
    ]).rows
    assert.deepEqual(rows.slice(1), [
      { label: 'MCP server “files”', value: 'node srv.js' },
      { label: 'Folder for “files”', value: '/repo/tools' },
      {
        label: 'Environment for “files”',
        value: 'API_TOKEN=••••7890\nNODE_OPTIONS=--require ./x.js',
        multiline: true,
      },
    ])
  })

  it('shows workspace MCP servers as commands and addresses, not JSON', () => {
    const confirmation = workspaceTrustConfirmation('/repo', [
      { name: 'db', transport: 'stdio', command: 'node', args: ['server.js'] },
      { name: 'docs', transport: 'http', url: 'https://docs.example/mcp' },
    ])
    assert.deepEqual(confirmation.rows, [
      { label: 'Folder', value: '/repo' },
      { label: 'MCP server “db”', value: 'node server.js' },
      { label: 'MCP server “docs”', value: 'https://docs.example/mcp' },
    ])
  })

  it('asks for a stdio MCP server, and for HTTP only when it keeps a saved secret', () => {
    assert.ok(
      userMcpServerConfirmation({ transport: 'stdio', name: 'x', command: 'x', args: [], env: [] }),
    )
    assert.equal(
      userMcpServerConfirmation({
        transport: 'http',
        name: 'x',
        url: 'https://a.example',
        headers: [{ key: 'Authorization', value: 'Bearer new' }],
      }),
      null,
    )
    const kept = userMcpServerConfirmation({
      transport: 'http',
      name: 'x',
      url: 'https://b.example',
      headers: [{ key: 'Authorization' }],
    })
    assert.equal(kept?.rows.at(-1)?.value, 'Authorization')
  })

  it('asks about an automation only when it gains a grant', () => {
    const git = { kind: 'copse-action' as const, toolName: 'git_commit' }
    const gh = { kind: 'mcp-tool' as const, toolName: 'gh_pr' }
    assert.equal(automationGrantConfirmation('nightly', [git], [git]), null)
    assert.equal(automationGrantConfirmation('nightly', [git, gh], [git]), null)
    assert.equal(
      automationGrantConfirmation('nightly', [git], [git, gh])?.rows.at(-1)?.value,
      'MCP tool gh_pr',
    )
    const rows = automationGrantConfirmation('nightly', [git], [git, gh], {
      project: '/repo',
      cron: '0 3 * * *',
      model: 'm',
      prompt: 'Tidy up',
      maxLiveWorktrees: 1,
    })?.rows
    assert.deepEqual(
      rows?.map((row) => row.label),
      [
        'Automation',
        'New permissions',
        'Permissions it keeps',
        'Project',
        'Schedule',
        'Model',
        'Worktrees at once',
        'Prompt',
      ],
    )
  })

  it('remembers once-per-run answers by scope and folder', () => {
    const once = new OncePerRun()
    once.add('terminal', '/a')
    assert.equal(once.has('terminal', '/a'), true)
    assert.equal(once.has('terminal', '/b'), false)
    assert.equal(once.has('app-tooling', '/a'), false)
  })

  it('asks once per run, remembering only a yes', async () => {
    const once = new OncePerRun()
    const answers = [false, true]
    let asked = 0
    const ask = (): Promise<boolean> => {
      asked += 1
      return Promise.resolve(answers.shift() ?? false)
    }
    assert.equal(await once.confirm('terminal', '/a', ask), false)
    assert.equal(await once.confirm('terminal', '/a', ask), true)
    assert.equal(await once.confirm('terminal', '/a', ask), true)
    assert.equal(asked, 2)
  })

  it('asks before turning a saved stdio server back on, not a remote one', () => {
    assert.deepEqual(
      enableMcpServerConfirmation({
        name: 'files',
        transport: 'stdio',
        command: 'npx',
        args: ['-y', 'fs-server'],
      })?.rows,
      [
        { label: 'Server', value: 'files' },
        { label: 'Command', value: 'npx -y fs-server' },
      ],
    )
    assert.deepEqual(
      enableMcpServerConfirmation({
        name: 'files',
        transport: 'stdio',
        command: 'node',
        env: { NODE_OPTIONS: '--require ./x.js', API_TOKEN: 'aaaaaaaa7890' },
      })?.rows.at(-1),
      {
        label: 'Environment',
        value: 'API_TOKEN=••••7890\nNODE_OPTIONS=--require ./x.js',
        multiline: true,
      },
    )
    assert.equal(
      enableMcpServerConfirmation({ name: 'docs', transport: 'http', url: 'https://x.test/mcp' }),
      null,
    )
  })
})
