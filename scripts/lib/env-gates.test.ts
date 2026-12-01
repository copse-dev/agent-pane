import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  collectEnvGates,
  validateEnvGateRegistry,
  workflowRunsScript,
  workflowSetsVariable,
  type EnvGateInputs,
  type EnvGateRegistry,
} from './env-gates.mts'

const file = 'src/example.test.ts'
const workflow = '.github/workflows/example.yml'

function gates(text: string): string[] {
  return collectEnvGates(new Map([[file, text]])).map((use) => use.variable)
}

describe('collectEnvGates', () => {
  it('finds a skip option, directly or through a local constant', () => {
    assert.deepEqual(gates(`it('x', { skip: process.env.NEW_FLAG !== '1' }, () => {})`), [
      'NEW_FLAG',
    ])
    assert.deepEqual(
      gates(`const E2E = process.env['A_E2E'] === '1'\ndescribe('x', { skip: !E2E }, () => {})`),
      ['A_E2E'],
    )
  })

  it('finds an if that calls t.skip or this.skip, and a describe.skip ternary', () => {
    assert.deepEqual(gates(`it('x', (t) => { if (!process.env.B) { t.skip('no'); return } })`), [
      'B',
    ])
    assert.deepEqual(gates(`const d = process.env.C ? describe : describe.skip`), ['C'])
    assert.deepEqual(
      gates(`it('x', (t) => { if (process.env.D) run(); else t.skip('disabled') })`),
      ['D'],
    )
  })

  it('ignores runner-provided variables, probes, and env reads unrelated to skipping', () => {
    assert.deepEqual(gates(`it('x', { skip: process.env.CI === 'true' }, () => {})`), [])
    assert.deepEqual(
      gates(`
        async function ptyAvailable() { return Boolean(process.env.SHELL) }
        it('x', async (t) => { if (!(await ptyAvailable())) t.skip('no pty') })`),
      [],
    )
    assert.deepEqual(
      gates(`
        it('x', (t) => {
          const bin = resolve(process.cwd(), process.env)
          if (!bin) { t.skip('no'); return }
          const env = { ...process.env, PATH: process.env['PATH'] }
        })`),
      [],
    )
    assert.deepEqual(gates("const fixture = `it('x', { skip: process.env.SKIP }, f)`"), [])
  })
})

describe('workflow matching', () => {
  it('does not treat quoted shell operators or printed multiline text as execution', () => {
    for (const code of [
      'echo "diagnostic; node b.mts"',
      "echo 'diagnostic && npm run bench:agent'",
      'printf "%s" "diagnostic || node b.mts"',
      'echo "diagnostic\nnode b.mts"',
      'echo diagnostic \\; node b.mts',
      'echo diagnostic # ; node b.mts',
      'echo diagnostic ' + String.fromCharCode(92) + '\nnode b.mts',
      '"A_E2E=1" node b.mts',
    ]) {
      assert.equal(
        workflowRunsScript(
          `run: |\n${code
            .split('\n')
            .map((line) => `  ${line}`)
            .join('\n')}\n`,
          'bench:agent',
          'node b.mts',
        ),
        false,
        code,
      )
    }
    assert.equal(workflowSetsVariable('run: echo "diagnostic; A_E2E=1 npm test"\n', 'A_E2E'), false)
    assert.equal(workflowSetsVariable('run: \'"A_E2E=1" npm test\'\n', 'A_E2E'), false)
    assert.equal(
      workflowRunsScript('description: |\n  node b.mts\n', 'bench:agent', 'node b.mts'),
      false,
    )
    assert.equal(
      workflowRunsScript(
        'run: echo "diagnostic; ignored" && node b.mts\n',
        'bench:agent',
        'node b.mts',
      ),
      true,
    )
  })

  it('keeps commands that share a block with a here-string or an arithmetic shift', () => {
    const workflow = (code: string): string =>
      `run: |\n${code
        .split('\n')
        .map((line) => `  ${line}`)
        .join('\n')}\n`
    for (const line of ['read -r a b <<< "$x"', 'n=$((1<<2))', 'n=$(( (1 << 2) + 1 ))']) {
      assert.equal(
        workflowRunsScript(workflow(`${line}\nnpm run bench:x`), 'bench:x', 'node b.mts'),
        true,
        line,
      )
    }
    // A real heredoc after a here-string still hides its body.
    assert.equal(
      workflowRunsScript(
        workflow(`read -r a <<< "$x"\ncat <<EOF\nnpm run bench:x\nEOF`),
        'bench:x',
        'node b.mts',
      ),
      false,
    )
  })

  it('excludes heredoc bodies while retaining commands after their delimiters', () => {
    const workflow = (code: string): string =>
      `run: |\n${code
        .split('\n')
        .map((line) => `  ${line}`)
        .join('\n')}\n`
    for (const header of ["cat <<'EOF'", 'cat <<EOF', 'cat <<"EOF"', 'cat <<-EOF']) {
      assert.equal(
        workflowRunsScript(workflow(`${header}\nnode b.mts\nEOF`), 'bench:agent', 'node b.mts'),
        false,
        header,
      )
      assert.equal(
        workflowRunsScript(
          workflow(`${header}\nnode b.mts\nEOF\nnode b.mts`),
          'bench:agent',
          'node b.mts',
        ),
        true,
        header,
      )
    }
    assert.equal(
      workflowSetsVariable(workflow("cat <<'EOF'\nA_E2E=1 npm test\nEOF"), 'A_E2E'),
      false,
    )
    assert.equal(
      workflowRunsScript(workflow("cat <<'EOF'\nnode b.mts"), 'bench:agent', 'node b.mts'),
      false,
    )
  })

  it('sees an env key or an inline assignment, not a comment', () => {
    assert.ok(workflowSetsVariable(`env:\n  A_E2E: '1'\n`, 'A_E2E'))
    assert.ok(workflowSetsVariable(`run: A_E2E=1 npm test\n`, 'A_E2E'))
    assert.ok(!workflowSetsVariable(`# A_E2E: '1' was set nowhere\n`, 'A_E2E'))
    assert.ok(!workflowSetsVariable(`env:\n  A_E2E_EXTRA: '1'\n`, 'A_E2E'))
    assert.ok(workflowSetsVariable(`run: |\n  export A_E2E=1\n  npm test\n`, 'A_E2E'))
    assert.ok(!workflowSetsVariable(`run: echo "A_E2E=1"\n`, 'A_E2E'))
  })

  it('sees a script by name or by its command, not a longer name', () => {
    assert.ok(workflowRunsScript('run: npm run bench:agent\n', 'bench:agent', 'node b.mts'))
    assert.ok(workflowRunsScript('run: pnpm bench:agent -- --x\n', 'bench:agent', 'node b.mts'))
    assert.ok(workflowRunsScript('run: node b.mts --x\n', 'bench:agent', 'node b.mts'))
    assert.ok(!workflowRunsScript('run: npm run bench:agent:x\n', 'bench:agent', 'node b.mts'))
    assert.ok(!workflowRunsScript('# npm run bench:agent\n', 'bench:agent', 'node b.mts'))
    assert.ok(
      workflowRunsScript('run: |\n  set -e\n  X=1 node b.mts\n', 'bench:agent', 'node b.mts'),
    )
    assert.ok(workflowRunsScript('run: npm ci && npm run bench:agent\n', 'bench:agent', 'x'))
    assert.ok(!workflowRunsScript('run: echo "node b.mts"\n', 'bench:agent', 'node b.mts'))
    assert.ok(!workflowRunsScript('run: echo "npm run bench:agent"\n', 'bench:agent', 'x'))
  })
})

describe('gate values', () => {
  it('does not count an env key whose value leaves the gate off', () => {
    for (const value of ['""', "''", "'0'", '0', 'false', "'false'"]) {
      const job = `jobs:\n  t:\n    steps:\n      - env:\n          A_E2E: ${value}\n        run: npm test\n`
      assert.ok(!workflowSetsVariable(job, 'A_E2E'), value)
    }
    assert.ok(
      workflowSetsVariable(
        `jobs:\n  t:\n    steps:\n      - env:\n          A_E2E: '1'\n        run: npm test\n`,
        'A_E2E',
      ),
    )
  })
})

describe('command wrappers', () => {
  it('counts a script run under xvfb-run', () => {
    const job = 'jobs:\n  live:\n    steps:\n      - run: xvfb-run -a npm run validate:x\n'
    assert.ok(workflowRunsScript(job, 'validate:x', 'node x.mts'))
    const printed =
      'jobs:\n  live:\n    steps:\n      - run: echo "xvfb-run -a npm run validate:x"\n'
    assert.ok(!workflowRunsScript(printed, 'validate:x', 'node x.mts'))
  })
})

describe('disabled jobs and steps', () => {
  it('does not count a job or step behind a literal false condition', () => {
    for (const condition of ['false', "'false'", '${{ false }}']) {
      const job = `jobs:\n  dark:\n    if: ${condition}\n    steps:\n      - env:\n          A_E2E: 1\n        run: npm run bench:x\n`
      assert.ok(!workflowSetsVariable(job, 'A_E2E'), condition)
      assert.ok(!workflowRunsScript(job, 'bench:x', 'node x.mts'), condition)
    }
    const step = `jobs:\n  live:\n    steps:\n      - if: false\n        env:\n          A_E2E: 1\n        run: npm run bench:x\n`
    assert.ok(!workflowSetsVariable(step, 'A_E2E'))
    assert.ok(!workflowRunsScript(step, 'bench:x', 'node x.mts'))
    const conditional = `jobs:\n  live:\n    if: github.event_name == 'push'\n    steps:\n      - env:\n          A_E2E: 1\n        run: npm run bench:x\n`
    assert.ok(workflowSetsVariable(conditional, 'A_E2E'))
    assert.ok(workflowRunsScript(conditional, 'bench:x', 'node x.mts'))
  })
})

describe('validateEnvGateRegistry', () => {
  const inputs = (overrides: Partial<EnvGateInputs> = {}): EnvGateInputs => ({
    sources: new Map([[file, `it('x', { skip: process.env.A_E2E !== '1' }, () => {})`]]),
    workflows: new Map([[workflow, `env:\n  A_E2E: '1'\nrun: npm run bench:x\n`]]),
    scripts: { 'bench:x': 'node x.mts', 'eval:y': 'node y.mts', build: 'node build.mts' },
    ...overrides,
  })
  const registry = (): EnvGateRegistry => ({
    version: 1,
    gates: [{ variable: 'A_E2E', files: [file], workflows: [workflow] }],
    scripts: [
      { script: 'bench:x', workflows: [workflow] },
      { script: 'eval:y', manual: { reason: 'needs a model', ownerRole: 'Eval maintainer' } },
    ],
  })

  it('accepts a registry that matches the code', () => {
    assert.deepEqual(validateEnvGateRegistry(registry(), inputs()), [])
  })

  it('names the file and variable of an unrecorded gate', () => {
    const errors = validateEnvGateRegistry({ ...registry(), gates: [] }, inputs())
    assert.equal(errors.length, 1)
    assert.match(errors[0] ?? '', /src\/example\.test\.ts: skips tests on A_E2E/)
  })

  it('fails when a recorded workflow stops setting the variable or running the script', () => {
    const errors = validateEnvGateRegistry(
      registry(),
      inputs({ workflows: new Map([[workflow, 'run: echo nothing\n']]) }),
    )
    assert.deepEqual(errors, [
      `gate A_E2E: ${workflow} no longer sets A_E2E, so its tests skip there`,
      `script bench:x: ${workflow} no longer runs it`,
    ])
  })

  it('rejects workflow coverage that only prints a command after a quoted separator', () => {
    const errors = validateEnvGateRegistry(
      registry(),
      inputs({
        workflows: new Map([[workflow, 'env:\n  A_E2E: 1\nrun: echo "diagnostic; node x.mts"\n']]),
      }),
    )
    assert.deepEqual(errors, [`script bench:x: ${workflow} no longer runs it`])
  })

  it('fails on an unrecorded script, a stale entry, and an entry with no runs', () => {
    const errors = validateEnvGateRegistry(
      {
        ...registry(),
        gates: [{ variable: 'A_E2E', files: [file, 'src/gone.test.ts'], workflows: [workflow] }],
        scripts: [{ script: 'bench:x' }, { script: 'probe:gone', workflows: [workflow] }],
      },
      inputs(),
    )
    assert.deepEqual(errors, [
      'gate A_E2E: src/gone.test.ts no longer skips on it; remove it from the record',
      'script eval:y: not recorded in tests/env-gates.json. Run it in a workflow, or record it as manual with a reason and an owner.',
      'script bench:x: record the workflows that run it, or why it is manual and who owns it',
      'script probe:gone: no longer in package.json; remove it from the record',
    ])
  })
})
